//! A schedule can use the normal host runtime, except for credential
//! subtrees, explicit secret files and all hardlinks to those files. Split
//! every ancestor of a protected entry instead of granting it recursively.
use crate::linux::{self, Key, Policy, READ_FILE, component, entries, key, pin};
use crate::refuse;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, ErrorKind};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

type Paths = BTreeSet<PathBuf>;
type Ids = HashSet<Key>;

// Resolve symlinks even on non-existent paths. A missing leaf beneath a
// symlinked parent still prevents a recursive grant on the real parent.
fn resolve(path: &Path, depth: usize) -> io::Result<PathBuf> {
    if depth > 40 || !path.is_absolute() {
        return Err(refuse("invalid credential path"));
    }
    let mut real = PathBuf::from("/");
    for part in path.components() {
        match part {
            Component::RootDir | Component::CurDir => {}
            Component::ParentDir => {
                real.pop();
            }
            Component::Normal(name) => {
                real.push(name);
                match pin(&real) {
                    Ok(file) if file.metadata()?.is_symlink() => {
                        let target = linux::readlink(&file)?;
                        real.pop();
                        real = resolve(&real.join(target), depth + 1)?;
                    }
                    Ok(_) => {}
                    Err(e)
                        if matches!(
                            e.kind(),
                            ErrorKind::NotFound | ErrorKind::PermissionDenied
                        ) => {}
                    Err(e) => return Err(e),
                }
            }
            _ => return Err(refuse("unsupported path")),
        }
    }
    Ok(real)
}

fn canonical(path: &Path) -> io::Result<PathBuf> {
    let path = resolve(path, 0)?;
    if path.parent().is_none() {
        return Err(refuse("refusing to deny filesystem root"));
    }
    Ok(path)
}

fn ancestors(paths: &Paths) -> Paths {
    paths
        .iter()
        .flat_map(|p| p.ancestors().skip(1).map(Path::to_owned))
        .collect()
}

struct Secret {
    fd: File,
    // The same dentry seen through two mounts must only count once.
    links: BTreeMap<(Key, OsString), PathBuf>,
}

#[derive(Default)]
struct Exclusions {
    dirs: Paths,
    deny: Paths,
    public: Paths,
    protected_dirs: Ids,
    link_parents: Ids,
    files: BTreeMap<Key, Secret>,
}

impl Exclusions {
    fn parse(flags: &[OsString]) -> io::Result<Self> {
        let mut this = Self::default();
        let mut files = Paths::new();
        for pair in flags.chunks_exact(2) {
            let input = Path::new(&pair[1]);
            let real = canonical(input)?;
            match pair[0].to_str() {
                Some("--deny-dir") => {
                    files.insert(canonical(&real.join("owner.token"))?);
                    this.dirs.insert(real);
                }
                Some("--deny-file") => {
                    files.insert(real);
                }
                Some("--allow-ro") => {
                    if input.ends_with("owner.token") || real.ends_with("owner.token") {
                        return Err(refuse("unsafe public token name"));
                    }
                    this.public.insert(real);
                }
                _ => return Err(refuse("unknown schedule option")),
            }
        }
        if this.dirs.is_empty() && files.is_empty() {
            return Err(refuse("no credential exclusions"));
        }
        for dir in &this.dirs {
            this.deny.insert(dir.clone());
            if let Ok(fd) = pin(dir) {
                let meta = fd.metadata()?;
                if !meta.is_dir() {
                    return Err(refuse("invalid credential directory"));
                }
                this.protected_dirs.insert(key(&meta));
            }
        }
        for path in files {
            this.deny.insert(path.clone());
            let parent = path
                .parent()
                .ok_or_else(|| refuse("missing credential parent"))?;
            let name = path
                .file_name()
                .ok_or_else(|| refuse("missing credential name"))?;
            // Keep both the parent and the returned file pinned. A source
            // hidden by systemd may be inaccessible inside a denied tree.
            let pair = pin(parent).and_then(|dir| component(&dir, name).map(|f| (dir, f)));
            let (dir, fd) = match pair {
                Ok(v) => v,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e)
                    if e.kind() == ErrorKind::PermissionDenied
                        && this.dirs.iter().any(|d| path.starts_with(d)) =>
                {
                    continue;
                }
                Err(e) => return Err(e),
            };
            let m = fd.metadata()?;
            if !m.is_file() {
                return Err(refuse("denied credential is not a regular file"));
            }
            let id = key(&m);
            this.files.entry(id).or_insert_with(|| Secret {
                fd,
                links: BTreeMap::new(),
            });
            this.record(id, key(&dir.metadata()?), name, &path);
        }
        Ok(this)
    }

    fn record(&mut self, id: Key, parent: Key, name: &OsStr, path: &Path) {
        if let Some(secret) = self.files.get_mut(&id) {
            secret
                .links
                .insert((parent, name.to_owned()), path.to_owned());
            self.link_parents.insert(parent);
            self.deny.insert(path.to_owned());
        }
    }

    fn missing(&self) -> io::Result<bool> {
        for secret in self.files.values() {
            if (secret.links.len() as u64) < secret.fd.metadata()?.nlink() {
                return Ok(true);
            }
        }
        Ok(false)
    }

    // Discover only a bounded number of aliases. Unknown links at the end
    // are a launch failure, never permission to grant the rest of the tree.
    fn scan(
        &mut self,
        roots: Paths,
        denied: bool,
        recursive: bool,
        until: Instant,
    ) -> io::Result<()> {
        let mut visited = Ids::new();
        let devices: HashSet<_> = self.files.keys().map(|id| id.0).collect();
        for root in roots {
            let mut left = 4000;
            let mut stack = vec![root];
            while let Some(path) = stack.pop() {
                if Instant::now() >= until || !self.missing()? {
                    return Ok(());
                }
                if left == 0 {
                    break;
                }
                if !denied && self.dirs.contains(&path) {
                    continue;
                }
                let Ok(dir) = pin(&path) else { continue };
                let meta = dir.metadata()?;
                let parent = key(&meta);
                if !meta.is_dir() || !devices.contains(&parent.0) || !visited.insert(parent) {
                    continue;
                }
                if denied {
                    self.protected_dirs.insert(parent);
                }
                let Ok(list) = entries(&dir) else { continue };
                for entry in list {
                    if left == 0 || Instant::now() >= until {
                        break;
                    }
                    left -= 1;
                    let Ok(item) = entry else { continue };
                    let name = item.file_name();
                    let Ok(fd) = component(&dir, &name) else {
                        continue;
                    };
                    let m = fd.metadata()?;
                    if m.is_dir() && recursive && devices.contains(&m.dev()) {
                        stack.push(path.join(name));
                    } else if m.is_file() && self.files.contains_key(&key(&m)) {
                        self.record(key(&m), parent, &name, &path.join(&name));
                        if !self.missing()? {
                            return Ok(());
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn account_for_links(&mut self) -> io::Result<()> {
        if !self.missing()? {
            return Ok(());
        }
        let budget = Duration::from_millis(250);
        self.scan(self.dirs.clone(), true, true, Instant::now() + budget)?;
        if !self.missing()? {
            return Ok(());
        }
        let shared = [
            "/", "/tmp", "/var", "/var/tmp", "/run", "/etc", "/usr", "/home", "/root", "/opt",
            "/srv", "/proc", "/sys", "/dev", "/bin", "/sbin", "/lib", "/lib64",
        ];
        let roots = env::current_dir()
            .into_iter()
            .chain(
                self.files
                    .values()
                    .flat_map(|secret| secret.links.values())
                    .flat_map(|p| p.ancestors().skip(1).take(2).map(Path::to_owned)),
            )
            .filter(|p| !self.dirs.contains(p) && !shared.iter().any(|s| p == Path::new(s)))
            .collect();
        let until = Instant::now() + budget;
        self.scan(roots, false, true, until)?;
        if self.missing()? {
            self.scan(ancestors(&self.deny), false, false, until)?
        }
        if self.missing()? {
            return Err(refuse("unaccounted credential hardlinks"));
        }
        Ok(())
    }

    fn grants(&self, policy: &Policy) -> io::Result<Ids> {
        let excluded: Paths = self.deny.union(&self.public).cloned().collect();
        let split = ancestors(&excluded);
        let mut granted = Ids::new();
        let mut pending = vec![(PathBuf::from("/"), pin(Path::new("/"))?)];
        while let Some((path, dir)) = pending.pop() {
            if self.protected_dirs.contains(&key(&dir.metadata()?)) {
                continue;
            }
            let list = match entries(&dir) {
                Ok(list) => list,
                Err(err) if err.kind() == ErrorKind::PermissionDenied => continue,
                Err(err) => return Err(err),
            };
            for item in list {
                let name = item?.file_name();
                let child = path.join(&name);
                if excluded.contains(&child) {
                    continue;
                }
                let Ok(fd) = component(&dir, &name) else {
                    continue;
                };
                let m = fd.metadata()?;
                if m.is_symlink() {
                    continue;
                }
                let id = key(&m);
                if split.contains(&child) {
                    if m.is_dir() {
                        pending.push((child, fd));
                    }
                } else if m.is_dir() {
                    if self.protected_dirs.contains(&id) || self.link_parents.contains(&id) {
                        continue;
                    }
                    policy.grant(&fd, policy.directory)?;
                    granted.insert(id);
                } else if !self.files.contains_key(&id) {
                    policy.grant(&fd, policy.file)?;
                }
            }
        }
        for path in &self.public {
            if self.deny.contains(path) {
                return Err(refuse("public token aliases a denied file"));
            }
            let fd = match pin(path) {
                Ok(file) => file,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let m = fd.metadata()?;
            if !m.is_file() || m.nlink() != 1 || self.files.contains_key(&key(&m)) {
                return Err(refuse("unsafe public token inode"));
            }
            policy.grant(&fd, READ_FILE)?;
        }
        Ok(granted)
    }

    fn verify(&self, granted: &Ids) -> io::Result<()> {
        if !self.protected_dirs.is_disjoint(granted) {
            return Err(refuse("credential directory was granted"));
        }
        for (id, secret) in &self.files {
            for ((parent, name), path) in &secret.links {
                let mut ancestors = path.ancestors().skip(1);
                let dir = pin(ancestors
                    .next()
                    .ok_or_else(|| refuse("missing credential parent"))?)?;
                let m = component(&dir, name)?.metadata()?;
                if key(&dir.metadata()?) != *parent || !m.is_file() || key(&m) != *id {
                    return Err(refuse("credential changed during validation"));
                }
                if granted.contains(parent) {
                    return Err(refuse("credential parent was granted"));
                }
                for ancestor in ancestors {
                    let m = pin(ancestor)?.metadata()?;
                    if !m.is_dir() || granted.contains(&key(&m)) {
                        return Err(refuse("denied hardlink under granted ancestor"));
                    }
                }
            }
            if secret.fd.metadata()?.nlink() != secret.links.len() as u64 {
                return Err(refuse("unaccounted credential hardlinks"));
            }
        }
        Ok(())
    }
}

pub fn restrict(flags: &[OsString], policy: &Policy) -> io::Result<()> {
    let mut exclusions = Exclusions::parse(flags)?;
    exclusions.account_for_links()?;
    let granted = exclusions.grants(policy)?;
    exclusions.verify(&granted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{DirBuilderExt, symlink};

    #[test]
    fn pinned_credentials_reject_post_scan_changes() -> io::Result<()> {
        let dir = env::temp_dir().join(format!("pinned-secret-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let file = dir.join("private");
        let alias = dir.join("other");
        fs::write(&file, "fixture")?;
        let guard = Exclusions::parse(&["--deny-file".into(), file.clone().into()])?;
        guard.verify(&Ids::new())?;
        fs::hard_link(&file, &alias)?;
        assert!(guard.verify(&Ids::new()).is_err());
        fs::remove_file(&alias)?;
        fs::rename(&file, &alias)?;
        fs::write(&file, "replacement")?;
        assert!(guard.verify(&Ids::new()).is_err());
        fs::remove_dir_all(dir)
    }

    #[test]
    fn missing_leaf_still_excludes_its_real_parent() -> io::Result<()> {
        let dir = env::temp_dir().join(format!("pinned-dir-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        fs::create_dir(dir.join("private"))?;
        symlink("./private", dir.join("alias"))?;
        symlink("alias/missing", dir.join("entry"))?;
        let guard = Exclusions::parse(&["--deny-file".into(), dir.join("entry").into()])?;
        assert!(
            guard
                .deny
                .contains(&dir.canonicalize()?.join("private/missing"))
        );
        symlink("loop", dir.join("loop"))?;
        assert!(canonical(&dir.join("loop")).is_err());
        fs::remove_dir_all(dir)
    }
}
