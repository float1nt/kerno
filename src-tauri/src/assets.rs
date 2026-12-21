use anyhow::{anyhow, Result};
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use crate::models::{GcAssetsResult, UploadAssetResult, WorkspaceInfo};

pub fn save_asset(assets_dir: &Path, bytes: &[u8], raw_ext: &str) -> Result<UploadAssetResult> {
    fs::create_dir_all(assets_dir)?;
    let ext: String = raw_ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(10)
        .collect();
    let ext = if ext.is_empty() { "bin".to_string() } else { ext };

    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let hash = format!("{:x}", hasher.finalize());

    let filename = format!("{}.{}", hash, ext);
    let target = assets_dir.join(&filename);
    if !target.exists() {
        fs::write(&target, bytes)?;
    }

    Ok(UploadAssetResult {
        url: format!("/api/assets/{}", filename),
        hash,
        size: bytes.len(),
    })
}

pub fn read_asset_bytes(assets_dir: &Path, raw_name: &str) -> Result<(Vec<u8>, &'static str)> {
    let filename = Path::new(raw_name)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| anyhow!("Invalid asset name"))?;
    let target = assets_dir.join(filename);
    if !target.exists() || !target.is_file() {
        anyhow::bail!("Asset not found");
    }
    let bytes = fs::read(&target)?;
    let ext = target
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    };
    Ok((bytes, mime))
}

/// 附件离线垃圾回收：扫描 blocks 全表（含回收站内块，防止恢复回收站后缺图）
pub fn gc_assets(conn: &Connection, assets_dir: &Path, grace_days: u32) -> Result<GcAssetsResult> {
    let mut referenced = HashSet::new();
    {
        let mut stmt = conn.prepare("SELECT content FROM blocks")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            let content = row?;
            let mut rest = content.as_str();
            while let Some(pos) = rest.find("/api/assets/") {
                let after = &rest[pos + "/api/assets/".len()..];
                let name: String = after
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
                    .collect();
                if !name.is_empty() {
                    referenced.insert(name);
                }
                rest = after;
            }
        }
    }

    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(u64::from(grace_days) * 86_400))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    let mut scanned = 0usize;
    let mut deleted_count = 0usize;
    let mut freed_bytes = 0u64;

    if assets_dir.exists() {
        for entry in fs::read_dir(assets_dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if !meta.is_file() {
                continue;
            }
            scanned += 1;
            let name = entry.file_name().to_string_lossy().to_string();
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            if !referenced.contains(&name) && modified <= cutoff {
                let len = meta.len();
                if fs::remove_file(entry.path()).is_ok() {
                    deleted_count += 1;
                    freed_bytes += len;
                }
            }
        }
    }

    Ok(GcAssetsResult {
        scanned,
        deleted_count,
        freed_bytes,
    })
}

pub fn get_workspace_info(
    conn: &Connection,
    db_path: &Path,
    assets_dir: &Path,
    device_id: &str,
) -> Result<WorkspaceInfo> {
    let db_size_bytes = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let mut asset_count = 0usize;
    let mut asset_bytes = 0u64;
    if assets_dir.exists() {
        for entry in fs::read_dir(assets_dir)? {
            let entry = entry?;
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    asset_count += 1;
                    asset_bytes += meta.len();
                }
            }
        }
    }

    let (block_count, page_count): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN type IN ('page', 'database') THEN 1 ELSE 0 END), 0)
         FROM blocks WHERE deleted_at IS NULL",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    Ok(WorkspaceInfo {
        runtime: "tauri".to_string(),
        db_path: db_path.to_string_lossy().to_string(),
        db_size_bytes,
        assets_dir: assets_dir.to_string_lossy().to_string(),
        asset_count,
        asset_bytes,
        device_id: device_id.to_string(),
        block_count,
        page_count,
    })
}
