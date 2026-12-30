/// Keep the real store, atomic replacements and syncs. Prefer a roomy Linux
/// tmpfs for write-heavy histories, falling back on small or absent mounts.
pub fn tempdir(min_free_mib: u64) -> tempfile::TempDir {
    if cfg!(target_os = "linux")
        && fs2::available_space("/dev/shm").is_ok_and(|free| free >= min_free_mib * 1024 * 1024)
        && let Ok(dir) = tempfile::tempdir_in("/dev/shm")
    {
        return dir;
    }
    tempfile::tempdir().unwrap()
}
