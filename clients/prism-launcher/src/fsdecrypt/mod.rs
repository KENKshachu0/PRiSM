//! Integrated 0BSD `fsdecrypt` extractor for SEGA arcade `.opt` (OPTION/exFAT)
//! and `.app` (APP/NTFS+VHD, including delta update chains) containers.
#![allow(dead_code)]

pub mod bootid;
pub mod crypto;
pub mod stream;
pub mod vhd;

use anyhow::{Result, anyhow};
use chrono::{FixedOffset, TimeZone};
use exfat_fs::dir::{Root, entry::fs::FsElement};
use ntfs::{
    Ntfs, NtfsAttributeType, NtfsTime, indexes::NtfsFileNameIndex,
    structured_values::NtfsStandardInformation,
};
use std::fs::{self, File, FileTimes, create_dir_all};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use self::bootid::ContainerType;
use self::stream::FscryptDecryptor;

/// Callback interface connecting `fsdecrypt` to PRiSM Launcher's safe path sandbox,
/// progress tracking, conflict resolution, and cancellation.
pub trait ExtractSink {
    fn is_cancelled(&self) -> bool;
    fn set_total_bytes(&mut self, total: u64);
    fn ensure_dir(&mut self, rel_path: &str) -> Result<PathBuf>;
    /// Write `reader` to `rel_path` respecting conflict policy and `EffectiveRoots`.
    /// Returns `Ok(Some(dest))` when written, `Ok(None)` when skipped.
    fn write_file(&mut self, rel_path: &str, reader: &mut dyn Read) -> Result<Option<PathBuf>>;
}

const NT_INTERVALS_TO_UNIX_EPOCH: u64 = 116_444_736_000_000_000;

fn exfat_utc_offset_seconds(raw: u8) -> i32 {
    if raw & 0x80 == 0 {
        0
    } else {
        let offset_quarters = (((raw & 0x7F) << 1) as i8) >> 1;
        offset_quarters as i32 * 15 * 60
    }
}

fn exfat_timestamp_to_system_time(
    timestamp: &exfat_fs::timestamp::Timestamp,
) -> Result<SystemTime> {
    let exfat_date = timestamp.date();
    let exfat_time = timestamp.time();
    let offset_seconds = exfat_utc_offset_seconds(timestamp.utc_offset() as u8);
    let fixed_offset = FixedOffset::east_opt(offset_seconds)
        .unwrap_or_else(|| FixedOffset::east_opt(0).unwrap());
    let chrono_date_time = match fixed_offset.with_ymd_and_hms(
        exfat_date.year as i32,
        exfat_date.month as u32,
        exfat_date.day as u32,
        exfat_time.hour as u32,
        exfat_time.minute as u32,
        exfat_time.second as u32,
    ) {
        chrono::LocalResult::Single(dt) => dt,
        _ => return Ok(UNIX_EPOCH),
    };
    let micros: u64 = chrono_date_time.timestamp_micros().try_into().unwrap_or(0);
    Ok(UNIX_EPOCH + Duration::from_micros(micros))
}

fn nt_timestamp_to_system_time(intervals_since_windows_epoch: u64) -> SystemTime {
    let intervals_since_unix_epoch =
        intervals_since_windows_epoch.saturating_sub(NT_INTERVALS_TO_UNIX_EPOCH);
    let nanos_since_unix_epoch = intervals_since_unix_epoch.saturating_mul(100);
    UNIX_EPOCH + Duration::from_nanos(nanos_since_unix_epoch)
}

fn ntfs_time_to_system_time(ntfs_time: NtfsTime) -> SystemTime {
    nt_timestamp_to_system_time(ntfs_time.nt_timestamp())
}

fn calculate_exfat_size(elements: &[FsElement<FscryptDecryptor<File>>]) -> Result<u64> {
    let mut total = 0u64;
    for element in elements {
        match element {
            FsElement::F(file) => total = total.saturating_add(file.len()),
            FsElement::D(directory) => {
                total = total.saturating_add(calculate_exfat_size(&directory.open()?)?);
            }
        }
    }
    Ok(total)
}

fn extract_exfat_elements(
    elements: &mut [FsElement<FscryptDecryptor<File>>],
    rel_prefix: &str,
    sink: &mut dyn ExtractSink,
) -> Result<()> {
    for element in elements {
        if sink.is_cancelled() {
            return Err(anyhow!("__PRISM_CANCELLED__"));
        }
        match element {
            FsElement::F(file) => {
                let name = file.name().to_string();
                let rel_path = if rel_prefix.is_empty() {
                    name
                } else {
                    format!("{rel_prefix}/{name}")
                };
                if let Some(dest_path) = sink.write_file(&rel_path, file)? {
                    let accessed = exfat_timestamp_to_system_time(file.timestamps().accessed());
                    let modified = exfat_timestamp_to_system_time(file.timestamps().modified());
                    if let (Ok(accessed), Ok(modified)) = (accessed, modified) {
                        let _ = fs::OpenOptions::new()
                            .write(true)
                            .open(&dest_path)
                            .and_then(|h| {
                                h.set_times(
                                    FileTimes::new()
                                        .set_accessed(accessed)
                                        .set_modified(modified),
                                )
                            });
                    }
                }
            }
            FsElement::D(directory) => {
                let name = directory.name().to_string();
                let rel_path = if rel_prefix.is_empty() {
                    name
                } else {
                    format!("{rel_prefix}/{name}")
                };
                let _ = sink.ensure_dir(&rel_path)?;
                let mut children = directory.open()?;
                extract_exfat_elements(&mut children, &rel_path, sink)?;
            }
        }
    }
    Ok(())
}

fn extract_internal_vhd(
    image_path: &Path,
    sequence_number: u8,
    temp_dir: &Path,
    key_dirs: &[PathBuf],
    cancel_check: &dyn Fn() -> bool,
) -> Result<PathBuf> {
    let vhd_filename = format!("internal_{sequence_number}.vhd");
    let unique = format!(
        ".prism-vhd-{}-{}-{sequence_number}.vhd",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let output_path = temp_dir.join(unique);

    let file = FscryptDecryptor::new_with_key_dirs(File::open(image_path)?, key_dirs)
        .map_err(|e| anyhow!(e))?;
    let mut fs = BufReader::with_capacity(256 * 1024, file);
    let mut ntfs = Ntfs::new(&mut fs)?;
    ntfs.read_upcase_table(&mut fs)?;

    let root_dir = ntfs.root_directory(&mut fs)?;
    let index = root_dir.directory_index(&mut fs)?;
    let mut finder = index.finder();

    let Some(entry) = NtfsFileNameIndex::find(&mut finder, &ntfs, &mut fs, &vhd_filename) else {
        return Err(anyhow!("容器内未找到 {vhd_filename}"));
    };
    let entry = entry?;
    let vhd_file = entry.to_file(&ntfs, &mut fs)?;
    let data_item = vhd_file
        .data(&mut fs, "")
        .ok_or_else(|| anyhow!("内部 VHD 缺少数据流"))??;
    let data_attr = data_item.to_attribute()?;
    let mut reader = BufReader::with_capacity(256 * 1024, data_attr.value(&mut fs)?.attach(&mut fs));

    let mut output_file = File::create(&output_path)?;
    loop {
        if cancel_check() {
            drop(output_file);
            let _ = fs::remove_file(&output_path);
            return Err(anyhow!("__PRISM_CANCELLED__"));
        }
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        output_file.write_all(buf)?;
        let n = buf.len();
        reader.consume(n);
    }
    output_file.flush()?;
    drop(reader);

    let mut attrs = vhd_file.attributes();
    while let Some(item) = attrs.next(&mut fs) {
        let item = item?;
        let attr = item.to_attribute()?;
        if let Ok(NtfsAttributeType::StandardInformation) = attr.ty() {
            let info = attr.resident_structured_value::<NtfsStandardInformation>()?;
            let _ = output_file.set_times(
                FileTimes::new()
                    .set_accessed(ntfs_time_to_system_time(info.access_time()))
                    .set_modified(ntfs_time_to_system_time(info.modification_time())),
            );
            break;
        }
    }

    Ok(output_path)
}

struct TempVhdGuard(Vec<PathBuf>);
impl Drop for TempVhdGuard {
    fn drop(&mut self) {
        for p in &self.0 {
            let _ = fs::remove_file(p);
        }
    }
}

/// Extract a single `.opt` (OPTION) or `.app` (APP, including automatic sibling
/// base/delta chain resolution in the same directory) container into `output_dir`.
pub fn extract_fscrypt_container(
    input_path: &Path,
    output_dir: &Path,
    key_dirs: &[PathBuf],
    sink: &mut dyn ExtractSink,
) -> Result<()> {
    let decryptor = FscryptDecryptor::new_with_key_dirs(File::open(input_path)?, key_dirs)
        .map_err(|e| anyhow!("无法解密容器（请确认文件完整或提供对应密钥 .bin）: {e}"))?;
    let bootid = decryptor.bootid;
    let game_id = std::str::from_utf8(&bootid.game_id)
        .unwrap_or("")
        .to_string();

    if bootid.container_type == ContainerType::OPTION {
        let mut root = Root::open(decryptor)?;
        let total = calculate_exfat_size(root.items())?;
        sink.set_total_bytes(total);
        create_dir_all(output_dir)?;
        extract_exfat_elements(root.items(), "", sink)?;
        return Ok(());
    }

    if bootid.container_type != ContainerType::APP {
        return Err(anyhow!(
            "暂不支持解包该容器类型 ({:#04x})，仅支持 .opt 与 .app",
            bootid.container_type
        ));
    }

    drop(decryptor);
    create_dir_all(output_dir)?;
    let mut temp_vhds = TempVhdGuard(Vec::new());

    if bootid.sequence_number == 0 {
        let vhd_path = extract_internal_vhd(
            input_path,
            0,
            output_dir,
            key_dirs,
            &|| sink.is_cancelled(),
        )?;
        temp_vhds.0.push(vhd_path.clone());
        vhd::extract_vhd(&vhd_path, output_dir, sink)?;
        return Ok(());
    }

    // Delta .app (sequence_number > 0): collect all sibling .app files for the same game_id
    // in the same folder, extract their internal VHDs, and link them by VHD parent GUID.
    let parent_dir = input_path
        .parent()
        .ok_or_else(|| anyhow!("无法定位增量 .app 所在目录"))?;
    let prefix = format!("{game_id}_");
    let mut candidates: Vec<(u8, PathBuf)> = Vec::new();
    if let Ok(entries) = fs::read_dir(parent_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let name = p.file_name().unwrap_or_default().to_string_lossy();
            if !name.starts_with(&prefix) || !name.to_ascii_lowercase().ends_with(".app") {
                continue;
            }
            if let Ok(f) = File::open(&p)
                .and_then(|f| FscryptDecryptor::new_with_key_dirs(f, key_dirs).map_err(std::io::Error::other))
            {
                if f.bootid.container_type == ContainerType::APP
                    && f.bootid.sequence_number <= bootid.sequence_number
                {
                    candidates.push((f.bootid.sequence_number, p));
                }
            }
        }
    }
    candidates.sort_by_key(|(seq, _)| *seq);

    let mut extracted: Vec<(vhd::VhdGuidInfo, PathBuf, PathBuf)> = Vec::new();
    for (seq, app_path) in candidates {
        let vhd_path = extract_internal_vhd(
            &app_path,
            seq,
            output_dir,
            key_dirs,
            &|| sink.is_cancelled(),
        )?;
        temp_vhds.0.push(vhd_path.clone());
        let info = vhd::read_vhd_guid_info(&vhd_path)
            .map_err(|e| anyhow!("读取 VHD 元信息失败: {e}"))?;
        extracted.push((info, app_path, vhd_path));
    }

    // Find target delta VHD and walk backwards via parent_id to base (parent_id == None).
    let target_canonical = fs::canonicalize(input_path).unwrap_or_else(|_| input_path.to_path_buf());
    let target_idx = extracted
        .iter()
        .position(|(_, p, _)| fs::canonicalize(p).unwrap_or_else(|_| p.clone()) == target_canonical)
        .ok_or_else(|| anyhow!("未能定位目标增量 VHD"))?;

    let mut chain_rev: Vec<PathBuf> = vec![extracted[target_idx].2.clone()];
    let mut parent_needed = extracted[target_idx].0.parent_id;
    let mut hops = 0usize;
    while let Some(need_guid) = parent_needed {
        hops += 1;
        if hops > 64 {
            return Err(anyhow!("增量 VHD 链存在循环依赖"));
        }
        let Some((info, _, vhd_path)) = extracted.iter().find(|(i, _, _)| i.own_id == need_guid) else {
            return Err(anyhow!(
                "缺少基础或中间版本 .app（需将 {game_id} 基础包放在同目录下）"
            ));
        };
        chain_rev.push(vhd_path.clone());
        parent_needed = info.parent_id;
    }
    chain_rev.reverse();
    let layers: Vec<&Path> = chain_rev.iter().map(PathBuf::as_path).collect();
    vhd::extract_chained_vhd(&layers, output_dir, sink)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{NT_INTERVALS_TO_UNIX_EPOCH, exfat_utc_offset_seconds, nt_timestamp_to_system_time};
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn exfat_offset_and_ntfs_epoch_convert_accurately() {
        assert_eq!(exfat_utc_offset_seconds(0x00), 0);
        assert_eq!(exfat_utc_offset_seconds(0x7F), 0);
        assert_eq!(exfat_utc_offset_seconds(0x80), 0);
        assert_eq!(exfat_utc_offset_seconds(0xA4), 9 * 3600);
        assert_eq!(exfat_utc_offset_seconds(0xE0), -8 * 3600);
        assert_eq!(nt_timestamp_to_system_time(NT_INTERVALS_TO_UNIX_EPOCH), UNIX_EPOCH);
        assert_eq!(
            nt_timestamp_to_system_time(NT_INTERVALS_TO_UNIX_EPOCH + 10_000_000),
            UNIX_EPOCH + Duration::from_secs(1)
        );
    }
}
