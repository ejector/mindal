//! The files that a host writes: its own in `<data folder>/hosts/` and the session's history.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

/// Makes a folder that only the user can enter, or checks that it is one. On Windows the data
/// folder's own rights do that.
pub fn private_folder(folder: &Path) -> io::Result<()> {
    #[cfg(unix)]
    let made = std::os::unix::fs::DirBuilderExt::mode(&mut fs::DirBuilder::new(), 0o700).create(folder);
    #[cfg(windows)]
    let made = fs::create_dir(folder);
    match made {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        result => return result,
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let found = fs::symlink_metadata(folder)?;
        // SAFETY: the call has no conditions.
        if !found.is_dir() || found.uid() != unsafe { libc::geteuid() } {
            let message = format!("{} is not a folder of this user", folder.display());
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, message));
        }
        if found.mode() & 0o077 != 0 {
            fs::set_permissions(folder, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

/// A file that is written beside its target and then takes its place; until then, and when
/// something fails, the target stays as it was.
pub struct Replacement {
    written: PathBuf,
    target: PathBuf,
}

impl Replacement {
    pub fn write(target: &Path, content: &[u8]) -> io::Result<Self> {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        // Mindal removes such names when the session is gone (`persistence.ts`).
        let suffix = format!(".{}-{}.tmp", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed));
        let mut written = target.as_os_str().to_owned();
        written.push(suffix);
        let replacement = Self { written: written.into(), target: target.into() };
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file: File = options.open(&replacement.written)?;
        file.write_all(content)?;
        file.sync_all()?;
        Ok(replacement)
    }

    pub fn put(self) -> io::Result<()> {
        let mut result = fs::rename(&self.written, &self.target);
        // On Windows the target may be open in another process for a moment.
        for _ in 0..10 {
            if !cfg!(windows) || result.is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
            result = fs::rename(&self.written, &self.target);
        }
        result
    }
}

impl Drop for Replacement {
    fn drop(&mut self) {
        // It is gone when it took the target's place.
        let _ = fs::remove_file(&self.written);
    }
}
