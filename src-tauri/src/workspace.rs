use std::{fs, io::Write, path::{Path, PathBuf}};

// The remembered path is authoritative. Launch arguments/environment must not
// switch an established desktop workspace.
pub fn resolve(settings: &Path, default: &Path, initial: Option<&Path>) -> std::io::Result<PathBuf> {
    fs::create_dir_all(settings)?;
    let pointer = settings.join("workspace-path.txt");
    if pointer.exists() {
        let saved = fs::read_to_string(&pointer)?;
        let directory = PathBuf::from(saved.trim());
        if saved.trim().is_empty() || !directory.is_absolute() || !directory.is_dir() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound,
                "原数据目录不存在，已停止启动以避免创建空看板。请恢复 workspace-path.txt 指向的目录。"));
        }
        return directory.canonicalize();
    }
    let directory = if let Some(initial) = initial {
        initial.canonicalize()?
    } else {
        fs::create_dir_all(default)?;
        default.canonicalize()?
    };
    if !directory.is_dir() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Workspace is not a directory"));
    }
    match fs::OpenOptions::new().write(true).create_new(true).open(&pointer) {
        Ok(mut file) => {
            file.write_all(directory.to_string_lossy().as_bytes())?;
            file.sync_all()?;
            Ok(directory)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => resolve(settings, default, None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn saved_path_survives_launch_changes_and_never_falls_back() {
        let root = std::env::temp_dir().join(format!("scrum-workspace-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        let settings = root.join("profile");
        let default = root.join("data");
        let other = root.join("other");
        fs::create_dir_all(&other).unwrap();
        let first = resolve(&settings, &default, None).unwrap();
        assert_eq!(first, resolve(&settings, &other, Some(&other)).unwrap());
        fs::remove_dir(&default).unwrap();
        assert!(resolve(&settings, &default, Some(&other)).is_err());
        assert!(!default.exists());
        let legacy = root.join("legacy-profile");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("workspace-path.txt"), other.canonicalize().unwrap().to_string_lossy().as_bytes()).unwrap();
        assert_eq!(resolve(&legacy, &default, None).unwrap(), other.canonicalize().unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
