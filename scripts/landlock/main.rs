//! One-shot launcher for an ACP scope or an isolated schedule. Keep all
//! descriptor and kernel operations on this single thread until exec.
#[cfg(not(all(
    target_os = "linux",
    target_pointer_width = "64",
    any(
        target_arch = "x86_64",
        target_arch = "aarch64",
        target_arch = "riscv64"
    )
)))]
compile_error!("unsupported Landlock syscall table");

mod acp;
mod linux;
mod schedule;

use std::ffi::OsString;
use std::io;
use std::os::unix::process::CommandExt;
use std::process::{self, Command};

fn refuse(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, reason)
}

fn launch(args: &[OsString], scheduled: bool) -> io::Result<()> {
    let split = args
        .iter()
        .position(|v| v == "--")
        .ok_or_else(|| refuse("missing command separator"))?;
    let (flags, argv) = args.split_at(split);
    if flags.is_empty() || !flags.len().is_multiple_of(2) || argv.len() < 2 {
        return Err(refuse("expected grant pairs and a command"));
    }
    let mut command = Command::new(&argv[1]);
    command.args(&argv[2..]);
    let policy = linux::Policy::start(scheduled)?;
    if scheduled {
        schedule::restrict(flags, &policy)?;
        policy.enforce()?;
    } else {
        let cwd = acp::grant(flags, &policy, &mut command)?;
        policy.enforce()?;
        linux::enter(&cwd)?;
    }
    Err(command.exec())
}

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let schedule = args.first().is_some_and(|s| s == "--schedule");
    if let Err(error) = launch(&args[usize::from(schedule)..], schedule) {
        let label = if schedule {
            "schedule-landlock"
        } else {
            "landlock-exec"
        };
        match error.raw_os_error() {
            Some(n) => eprintln!("{label}: [Errno {n}] {error}"),
            None => eprintln!("{label}: {error}"),
        }
        process::exit(126)
    }
}
