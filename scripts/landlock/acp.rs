//! ACP has one read-only memory tree, one separate writable provider home,
//! and an explicit runtime list. The caller never grants a whole install root.
use crate::linux::{self, EXECUTE, IOCTL_DEV, Policy, READ_DIR, READ_FILE, pin};
use crate::refuse;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const PUBLIC: &str = "/run/credentials/hilbert.service/public.token";
const RESOLVERS: [&str; 4] = [
    "/run/systemd/resolve/stub-resolv.conf",
    "/run/systemd/resolve/resolv.conf",
    "/run/resolvconf/resolv.conf",
    "/run/NetworkManager/resolv.conf",
];

#[cfg(target_arch = "x86_64")]
const LOADER: (&str, &str) = ("x86_64-linux-gnu", "ld-linux-x86-64.so.2");
#[cfg(target_arch = "aarch64")]
const LOADER: (&str, &str) = ("aarch64-linux-gnu", "ld-linux-aarch64.so.1");
#[cfg(target_arch = "riscv64")]
const LOADER: (&str, &str) = ("riscv64-linux-gnu", "ld-linux-riscv64-lp64d.so.1");

fn check(path: &Path, writable: bool) -> io::Result<()> {
    let invalid = || refuse("unsafe grant root");
    let s = path
        .to_str()
        .and_then(|p| p.strip_prefix('/'))
        .ok_or_else(invalid)?;
    let parts: Vec<_> = s.split('/').collect();
    if parts.len() < 2
        || parts
            .iter()
            .any(|p| matches!(*p, "" | "." | ".." | "ssh" | ".ssh"))
        || matches!(parts[0], "home" | "root" | "proc" | "sys" | "dev" | "boot")
        || (parts.starts_with(&["var", "lib", "hilbert"])
            && (parts.len() == 3 || parts[3] == "home"))
        || (parts[0] == "var" && parts.len() == 2)
        || (parts[0] == "usr" && (parts.len() == 2 || (parts[1] == "local" && parts.len() == 3)))
        || (matches!(parts[0], "etc" | "run") && (writable || path != Path::new(PUBLIC)))
        || (writable && matches!(parts[0], "usr" | "bin" | "sbin" | "lib" | "lib64"))
    {
        return Err(invalid());
    }
    Ok(())
}

fn scope(name: &str) -> bool {
    name.strip_prefix("dm-")
        .or_else(|| name.strip_prefix("group--"))
        .is_some_and(|id| {
            !id.is_empty() && !id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit())
        })
}

fn home(vault: &Path) -> io::Result<(PathBuf, File)> {
    let invalid = || refuse("invalid installed vault layout");
    let parent = vault.parent().ok_or_else(invalid)?;
    let leaf = vault
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or_else(invalid)?;
    let (base, id) = if leaf == "vault" {
        (parent.join("scopes"), "owner")
    } else if parent.ends_with("scopes") && scope(leaf) {
        (parent.to_owned(), leaf)
    } else {
        return Err(invalid());
    };
    let name = format!("acp-{id}");
    let path = base.join(&name);
    check(&path, true)?;
    let fd = linux::private_home(&pin(&base)?, &name)?;
    Ok((path, fd))
}

fn runtime(policy: &Policy) -> io::Result<()> {
    let libdir = format!("/usr/lib/{}", LOADER.0);
    let loader = format!("{libdir}/{}", LOADER.1);
    for (path, exec) in [
        (libdir.as_str(), false),
        (loader.as_str(), true),
        ("/etc/ld.so.cache", false),
        ("/etc/ssl/openssl.cnf", false),
        ("/etc/resolv.conf", false),
        ("/etc/hosts", false),
        ("/etc/nsswitch.conf", false),
        ("/etc/ssl/certs/ca-certificates.crt", false),
        ("/usr/bin/env", true),
        ("/usr/bin/dash", true),
        ("/usr/bin/node", true),
        ("/usr/local/bin/node", true),
    ] {
        let mut fd = match pin(Path::new(path)) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if path == "/etc/resolv.conf" && fd.metadata()?.is_symlink() {
            let target = linux::readlink(&fd)?;
            // Read the pinned link itself, then open only a fixed resolver.
            let trusted = RESOLVERS
                .iter()
                .find(|p| target == Path::new(*p) || target == Path::new(&format!("..{p}")))
                .ok_or_else(|| refuse("unexpected resolver symlink"))?;
            fd = pin(Path::new(trusted))?;
        }
        let meta = fd.metadata()?;
        let valid = if path == libdir {
            meta.is_dir()
        } else {
            meta.is_file()
        };
        if !valid {
            return Err(refuse("invalid system runtime file"));
        }
        policy.grant(&fd, READ_FILE | if exec { EXECUTE } else { 0 })?;
    }
    Ok(())
}

pub fn grant(flags: &[OsString], policy: &Policy, command: &mut Command) -> io::Result<File> {
    let cwd = Path::new(&flags[1]);
    check(cwd, true)?;
    let vault = pin(cwd)?;
    if !vault.metadata()?.is_dir() {
        return Err(refuse("expected vault directory"));
    }
    let access = policy.directory & !IOCTL_DEV;
    let writable = if flags[0] == "--acp-vault" {
        let (home, fd) = home(cwd)?;
        policy.grant(&vault, READ_DIR | READ_FILE)?;
        policy.grant(&fd, access)?;
        command
            .env("HOME", &home)
            .env("TMPDIR", &home)
            .env("ASSISTANT_VAULT_DIR", cwd);
        home
    } else if flags[0] == "--rw" {
        policy.grant(&vault, access)?;
        cwd.to_owned()
    } else {
        return Err(refuse("expected --acp-vault or --rw"));
    };

    for pair in flags[2..].chunks_exact(2) {
        if pair[0] != "--ro" {
            return Err(refuse("expected --ro"));
        }
        let path = Path::new(&pair[1]);
        check(path, false)?;
        if [cwd, &writable]
            .iter()
            .any(|root| path.starts_with(root) || root.starts_with(path))
        {
            return Err(refuse("runtime grant overlaps a scope"));
        }
        let file = pin(path)?;
        let meta = file.metadata()?;
        let rights = if meta.is_file() && meta.nlink() == 1 {
            if path != Path::new(PUBLIC) && meta.mode() & 0o111 != 0 {
                READ_FILE | EXECUTE
            } else {
                READ_FILE
            }
        } else if meta.is_dir() && path != Path::new(PUBLIC) {
            READ_FILE | READ_DIR | EXECUTE
        } else {
            return Err(refuse("unsafe runtime grant"));
        };
        policy.grant(&file, rights)?;
    }
    runtime(policy)?;
    Ok(vault)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grants_are_absolute_and_narrow() {
        for name in [
            "/",
            "/var/lib",
            "/var/lib/hilbert/home/user",
            "/usr/local/bin",
            "/tmp//foo",
            "/tmp/../etc",
            "/proc/self/fd/4",
            "/x/ssh/y",
            "/x/.ssh",
            "/run/other",
            "/etc/resolv.conf",
        ] {
            assert!(check(Path::new(name), false).is_err());
        }
        assert!(check(Path::new(PUBLIC), false).is_ok());
        assert!(check(Path::new(PUBLIC), true).is_err());
        assert!(check(Path::new("/usr/local/bin/agy"), true).is_err());
    }

    #[test]
    fn scope_ids_are_strict() {
        assert!(scope("dm-42") && scope("group--1"));
        for id in [
            "dm-0",
            "dm-",
            "dm-01",
            "dm--5",
            "group-2",
            "group--4a",
            "group--00",
            "owner",
        ] {
            assert!(!scope(id));
        }
    }
}
