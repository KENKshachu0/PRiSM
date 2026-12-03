//! Shared resilient HTTP downloader with exponential backoff and validated `Range` / `If-Range` resume.
use reqwest::StatusCode;
use reqwest::header::{CONTENT_RANGE, ETAG, HeaderMap, HeaderValue, IF_RANGE, RANGE, USER_AGENT};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const PROGRESS_RESET_THRESHOLD: u64 = 64 * 1024;
const SPEED_WINDOW: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, Default)]
pub struct CancelToken {
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub async fn cancelled(&self) {
        loop {
            if self.is_cancelled() {
                return;
            }
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DownloadError {
    Cancelled,
    TooLarge { limit: u64 },
    HttpStatus(u16),
    Io(String),
    Network(String),
}

impl fmt::Display for DownloadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => write!(f, "下载已取消"),
            Self::TooLarge { .. } => write!(f, "下载文件超过大小限制"),
            Self::HttpStatus(code) => write!(f, "服务器返回 HTTP {code}"),
            Self::Io(msg) | Self::Network(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for DownloadError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub bytes_per_sec: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DownloadSummary {
    pub bytes_written: u64,
    pub total_bytes: Option<u64>,
}

#[derive(Clone, Copy)]
pub struct DownloadOptions<'a> {
    pub bearer_token: Option<&'a str>,
    pub user_agent: Option<&'a str>,
    pub max_bytes: Option<u64>,
    pub checksummed: bool,
    pub chunk_timeout: Duration,
    pub max_consecutive_retries: usize,
    pub max_total_attempts: usize,
    pub backoff_base: Duration,
    pub cancel: Option<&'a CancelToken>,
}

pub trait DownloadSink {
    fn write_chunk(&mut self, chunk: &[u8]) -> Result<(), String>;
    fn reset(&mut self) -> Result<(), String>;
    fn len(&self) -> u64;
    fn on_total_size(&mut self, _total: u64) {}
    fn on_progress(&mut self, _progress: DownloadProgress) {}
}

pub fn parse_content_range_total(header: Option<&str>) -> Option<u64> {
    let raw = header?.trim();
    let (unit_part, total_part) = raw.split_once('/')?;
    if !unit_part.trim_start().to_ascii_lowercase().starts_with("bytes ") {
        return None;
    }
    let total = total_part.trim();
    if total == "*" {
        return None;
    }
    total.parse::<u64>().ok()
}

pub fn parse_content_range_bounds(header: Option<&str>) -> Option<(u64, u64, u64)> {
    let raw = header?.trim();
    let (unit, spec) = raw.split_once(char::is_whitespace)?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (range_part, total_part) = spec.trim().split_once('/')?;
    let (start_part, end_part) = range_part.split_once('-')?;
    let start = start_part.trim().parse::<u64>().ok()?;
    let end = end_part.trim().parse::<u64>().ok()?;
    let total = total_part.trim().parse::<u64>().ok()?;
    if start <= end && end < total {
        Some((start, end, total))
    } else {
        None
    }
}

pub fn parse_strong_etag(headers: &HeaderMap) -> Option<HeaderValue> {
    headers
        .get(ETAG)
        .filter(|v| {
            v.to_str().is_ok_and(|s| {
                let t = s.trim();
                t.len() >= 2 && t.starts_with('"') && t.ends_with('"')
            })
        })
        .cloned()
}

pub fn validate_partial_response(
    headers: &HeaderMap,
    content_length: Option<u64>,
    expected_offset: u64,
    expected_total: Option<u64>,
    strong_etag: Option<&HeaderValue>,
    checksummed: bool,
) -> Result<u64, &'static str> {
    let cr = headers.get(CONTENT_RANGE).and_then(|v| v.to_str().ok());
    let Some((start, end, total)) = parse_content_range_bounds(cr) else {
        return Err("断点续传响应与原文件不一致");
    };
    if start != expected_offset || end.checked_add(1) != Some(total) {
        return Err("断点续传响应与原文件不一致");
    }
    if expected_total.is_some_and(|prev| prev != total) {
        return Err("断点续传响应与原文件不一致");
    }
    if content_length.is_some_and(|cl| Some(cl) != total.checked_sub(expected_offset)) {
        return Err("断点续传响应与原文件不一致");
    }
    let etag_ok = match (strong_etag, headers.get(ETAG)) {
        (Some(prev), Some(curr)) => prev == curr,
        (Some(_), None) => checksummed,
        (None, _) => true,
    };
    if !etag_ok {
        return Err("断点续传响应与原文件不一致");
    }
    Ok(total)
}

async fn wait_cancel(cancel: Option<&CancelToken>) {
    match cancel {
        Some(token) => token.cancelled().await,
        None => std::future::pending().await,
    }
}

fn is_cancelled(cancel: Option<&CancelToken>) -> bool {
    cancel.is_some_and(CancelToken::is_cancelled)
}

fn reset_sink_with_progress<S: DownloadSink>(
    sink: &mut S,
    total_bytes: Option<u64>,
) -> Result<(), DownloadError> {
    sink.reset().map_err(DownloadError::Io)?;
    sink.on_progress(DownloadProgress {
        downloaded_bytes: 0,
        total_bytes,
        bytes_per_sec: Some(0),
    });
    Ok(())
}

pub async fn download_resilient_to_sink<S: DownloadSink>(
    client: &reqwest::Client,
    url: &str,
    options: &DownloadOptions<'_>,
    sink: &mut S,
) -> Result<DownloadSummary, DownloadError> {
    let max_attempts = options.max_total_attempts.max(1);
    let mut expected_total: Option<u64> = None;
    let mut strong_etag: Option<HeaderValue> = None;
    let mut consecutive_failures = 0usize;
    let mut total_attempts = 0usize;
    let mut max_offset_seen = 0u64;
    let mut last_error = "下载失败".to_string();

    loop {
        if is_cancelled(options.cancel) {
            return Err(DownloadError::Cancelled);
        }

        if total_attempts > 0 {
            let shift = consecutive_failures.saturating_sub(1).min(2) as u32;
            let delay = options.backoff_base.saturating_mul(1u32 << shift);
            if !delay.is_zero() {
                tokio::select! {
                    biased;
                    _ = wait_cancel(options.cancel) => return Err(DownloadError::Cancelled),
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        }
        total_attempts += 1;

        let can_resume = sink.len() > 0 && (strong_etag.is_some() || options.checksummed);
        if !can_resume && sink.len() > 0 {
            reset_sink_with_progress(sink, None)?;
            expected_total = None;
            strong_etag = None;
        }

        let mut request = client.get(url);
        if let Some(token) = options.bearer_token {
            request = request.bearer_auth(token);
        }
        if let Some(ua) = options.user_agent {
            request = request.header(USER_AGENT, ua);
        }
        if can_resume {
            request = request.header(RANGE, format!("bytes={}-", sink.len()));
            if let Some(etag) = &strong_etag {
                request = request.header(IF_RANGE, etag);
            }
        }

        let mut attempt_failed = false;
        let response_opt = tokio::select! {
            biased;
            _ = wait_cancel(options.cancel) => return Err(DownloadError::Cancelled),
            res = tokio::time::timeout(options.chunk_timeout, request.send()) => match res {
                Ok(Ok(resp)) => Some(resp),
                Ok(Err(e)) => {
                    last_error = format!("请求下载失败: {e}");
                    attempt_failed = true;
                    None
                }
                Err(_) => {
                    last_error = "请求下载超时".to_string();
                    attempt_failed = true;
                    None
                }
            }
        };

        if let Some(mut response) = response_opt {
            let status = response.status();
            if status == StatusCode::PARTIAL_CONTENT && can_resume {
                match validate_partial_response(
                    response.headers(),
                    response.content_length(),
                    sink.len(),
                    expected_total,
                    strong_etag.as_ref(),
                    options.checksummed,
                ) {
                    Ok(total) => {
                        if let Some(limit) = options.max_bytes {
                            if total > limit {
                                return Err(DownloadError::TooLarge { limit });
                            }
                        }
                        expected_total = Some(total);
                        sink.on_total_size(total);
                    }
                    Err(msg) => {
                        reset_sink_with_progress(sink, None)?;
                        expected_total = None;
                        strong_etag = None;
                        last_error = msg.to_string();
                        attempt_failed = true;
                    }
                }
            } else if status == StatusCode::OK {
                let new_total = response.content_length();
                if let Some(limit) = options.max_bytes {
                    if new_total.is_some_and(|t| t > limit) {
                        return Err(DownloadError::TooLarge { limit });
                    }
                }
                let new_etag = parse_strong_etag(response.headers());
                if strong_etag
                    .as_ref()
                    .zip(new_etag.as_ref())
                    .is_some_and(|(a, b)| a != b)
                {
                    max_offset_seen = 0;
                }
                if sink.len() > 0 {
                    reset_sink_with_progress(sink, new_total)?;
                }
                expected_total = new_total;
                strong_etag = new_etag;
                if let Some(t) = expected_total {
                    sink.on_total_size(t);
                }
            } else if status == StatusCode::RANGE_NOT_SATISFIABLE && can_resume {
                let etag_conflict = strong_etag
                    .as_ref()
                    .zip(response.headers().get(ETAG))
                    .is_some_and(|(a, b)| a != b);
                let cr_total = parse_content_range_total(
                    response
                        .headers()
                        .get(CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok()),
                );
                if !etag_conflict && cr_total.or(expected_total).is_some_and(|t| t == sink.len()) {
                    let len = sink.len();
                    return Ok(DownloadSummary {
                        bytes_written: len,
                        total_bytes: Some(len),
                    });
                }
                reset_sink_with_progress(sink, None)?;
                expected_total = None;
                strong_etag = None;
                last_error = "续传范围无效".to_string();
                attempt_failed = true;
            } else if status.is_client_error()
                && status != StatusCode::REQUEST_TIMEOUT
                && status != StatusCode::TOO_MANY_REQUESTS
            {
                return Err(DownloadError::HttpStatus(status.as_u16()));
            } else {
                last_error = format!("服务器返回 HTTP {}", status.as_u16());
                attempt_failed = true;
            }

            if !attempt_failed {
                let mut stream_failed = false;
                let mut speed_window_start = Instant::now();
                let mut speed_window_bytes = 0u64;

                loop {
                    if is_cancelled(options.cancel) {
                        return Err(DownloadError::Cancelled);
                    }
                    let next_chunk = tokio::select! {
                        biased;
                        _ = wait_cancel(options.cancel) => return Err(DownloadError::Cancelled),
                        res = tokio::time::timeout(options.chunk_timeout, response.chunk()) => match res {
                            Ok(Ok(chunk)) => Ok(chunk),
                            Ok(Err(e)) => Err(format!("读取下载流失败: {e}")),
                            Err(_) => Err("读取下载流超时".to_string()),
                        }
                    };
                    let next_chunk = match next_chunk {
                        Ok(chunk) => chunk,
                        Err(msg) => {
                            last_error = msg;
                            stream_failed = true;
                            break;
                        }
                    };
                    let Some(chunk) = next_chunk else {
                        break;
                    };
                    if let Some(limit) = options.max_bytes {
                        if sink
                            .len()
                            .checked_add(chunk.len() as u64)
                            .is_none_or(|next| next > limit)
                        {
                            return Err(DownloadError::TooLarge { limit });
                        }
                    }
                    sink.write_chunk(&chunk).map_err(DownloadError::Io)?;
                    speed_window_bytes = speed_window_bytes.saturating_add(chunk.len() as u64);

                    let elapsed = speed_window_start.elapsed();
                    let bytes_per_sec = if elapsed >= SPEED_WINDOW {
                        let bps = ((speed_window_bytes as f64) / elapsed.as_secs_f64()) as u64;
                        speed_window_start = Instant::now();
                        speed_window_bytes = 0;
                        Some(bps)
                    } else {
                        None
                    };
                    sink.on_progress(DownloadProgress {
                        downloaded_bytes: sink.len(),
                        total_bytes: expected_total,
                        bytes_per_sec,
                    });
                }

                if !stream_failed {
                    let written = sink.len();
                    if expected_total.is_none() || expected_total == Some(written) {
                        return Ok(DownloadSummary {
                            bytes_written: written,
                            total_bytes: expected_total,
                        });
                    }
                    if expected_total.is_some_and(|t| written > t) {
                        reset_sink_with_progress(sink, None)?;
                        expected_total = None;
                        strong_etag = None;
                        last_error = "下载文件长度与服务器声明不一致".to_string();
                    } else {
                        last_error = "下载数据流提前中断".to_string();
                    }
                }
            }
        }

        let current_offset = sink.len();
        let net_progress = current_offset.saturating_sub(max_offset_seen);
        if current_offset > max_offset_seen {
            max_offset_seen = current_offset;
        }
        if net_progress >= PROGRESS_RESET_THRESHOLD {
            consecutive_failures = 0;
        } else {
            consecutive_failures += 1;
        }
        if consecutive_failures > options.max_consecutive_retries || total_attempts >= max_attempts
        {
            return Err(DownloadError::Network(last_error));
        }
    }
}

struct VecSink<F> {
    bytes: Vec<u8>,
    on_progress: F,
}

impl<F: FnMut(DownloadProgress)> DownloadSink for VecSink<F> {
    fn write_chunk(&mut self, chunk: &[u8]) -> Result<(), String> {
        self.bytes.extend_from_slice(chunk);
        Ok(())
    }

    fn reset(&mut self) -> Result<(), String> {
        self.bytes.clear();
        Ok(())
    }

    fn len(&self) -> u64 {
        self.bytes.len() as u64
    }

    fn on_progress(&mut self, progress: DownloadProgress) {
        (self.on_progress)(progress);
    }
}

pub async fn download_to_vec<F: FnMut(DownloadProgress)>(
    client: &reqwest::Client,
    url: &str,
    options: &DownloadOptions<'_>,
    on_progress: F,
) -> Result<Vec<u8>, DownloadError> {
    let mut sink = VecSink {
        bytes: Vec::new(),
        on_progress,
    };
    download_resilient_to_sink(client, url, options, &mut sink).await?;
    Ok(sink.bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;

    fn test_options<'a>(
        checksummed: bool,
        max_bytes: Option<u64>,
        cancel: Option<&'a CancelToken>,
    ) -> DownloadOptions<'a> {
        DownloadOptions {
            bearer_token: None,
            user_agent: Some("prism-test/1.0"),
            max_bytes,
            checksummed,
            chunk_timeout: Duration::from_secs(5),
            max_consecutive_retries: 3,
            max_total_attempts: 8,
            backoff_base: Duration::from_millis(10),
            cancel,
        }
    }

    fn read_http_request(socket: &mut std::net::TcpStream) -> String {
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        loop {
            let n = socket.read(&mut tmp).unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[test]
    fn parses_content_range_and_strong_etag() {
        assert_eq!(
            parse_content_range_bounds(Some("bytes 0-5/6")),
            Some((0, 5, 6))
        );
        assert_eq!(
            parse_content_range_bounds(Some("Bytes  10-19/100 ")),
            Some((10, 19, 100))
        );
        assert_eq!(parse_content_range_bounds(Some("bytes 5-4/6")), None);
        assert_eq!(parse_content_range_bounds(Some("bytes 0-6/6")), None);
        assert_eq!(parse_content_range_bounds(Some("bytes */6")), None);
        assert_eq!(parse_content_range_bounds(Some("bytes 0-5/*")), None);
        assert_eq!(parse_content_range_bounds(Some("items 0-5/6")), None);
        assert_eq!(parse_content_range_bounds(None), None);

        assert_eq!(parse_content_range_total(Some("bytes 0-5/6")), Some(6));
        assert_eq!(parse_content_range_total(Some("bytes */10")), Some(10));
        assert_eq!(parse_content_range_total(Some("bytes */*")), None);
        assert_eq!(parse_content_range_total(Some("bytes 0-5/*")), None);
        assert_eq!(parse_content_range_total(Some("items 0-5/10")), None);
        assert_eq!(parse_content_range_total(None), None);

        let mut strong = HeaderMap::new();
        strong.insert(ETAG, HeaderValue::from_static("\"v1\""));
        assert_eq!(
            parse_strong_etag(&strong),
            Some(HeaderValue::from_static("\"v1\""))
        );

        let mut weak = HeaderMap::new();
        weak.insert(ETAG, HeaderValue::from_static("W/\"v1\""));
        assert_eq!(parse_strong_etag(&weak), None);

        let mut broken = HeaderMap::new();
        broken.insert(ETAG, HeaderValue::from_static("\""));
        assert_eq!(parse_strong_etag(&broken), None);
        assert_eq!(parse_strong_etag(&HeaderMap::new()), None);
    }

    #[test]
    fn validates_partial_responses() {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 6-11/12"));
        headers.insert(ETAG, HeaderValue::from_static("\"v1\""));
        let etag_v1 = HeaderValue::from_static("\"v1\"");

        assert_eq!(
            validate_partial_response(&headers, Some(6), 6, Some(12), Some(&etag_v1), false),
            Ok(12)
        );
        // Offset mismatch
        assert!(
            validate_partial_response(&headers, Some(6), 5, Some(12), Some(&etag_v1), false)
                .is_err()
        );
        // Total mismatch vs previous
        assert!(
            validate_partial_response(&headers, Some(6), 6, Some(13), Some(&etag_v1), false)
                .is_err()
        );
        // Content-Length mismatch vs remaining bytes
        assert!(
            validate_partial_response(&headers, Some(5), 6, Some(12), Some(&etag_v1), false)
                .is_err()
        );
        // End < total - 1
        let mut short_end = HeaderMap::new();
        short_end.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 6-10/12"));
        short_end.insert(ETAG, HeaderValue::from_static("\"v1\""));
        assert!(
            validate_partial_response(&short_end, Some(5), 6, Some(12), Some(&etag_v1), false)
                .is_err()
        );
        // Changed ETag fails even when checksummed=true
        let mut changed_etag = HeaderMap::new();
        changed_etag.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 6-11/12"));
        changed_etag.insert(ETAG, HeaderValue::from_static("\"v2\""));
        assert!(
            validate_partial_response(&changed_etag, Some(6), 6, Some(12), Some(&etag_v1), true)
                .is_err()
        );
        // Missing ETag when strong_etag existed: rejected if !checksummed, allowed if checksummed
        let mut missing_etag = HeaderMap::new();
        missing_etag.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 6-11/12"));
        assert!(
            validate_partial_response(&missing_etag, Some(6), 6, Some(12), Some(&etag_v1), false)
                .is_err()
        );
        assert_eq!(
            validate_partial_response(&missing_etag, Some(6), 6, Some(12), Some(&etag_v1), true),
            Ok(12)
        );
    }

    #[tokio::test]
    async fn retries_initial_503_with_backoff_and_succeeds() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();

        let server = std::thread::spawn(move || {
            for i in 0..2 {
                let (mut socket, _) = listener.accept().unwrap();
                let _ = read_http_request(&mut socket);
                hits_clone.fetch_add(1, Ordering::SeqCst);
                if i == 0 {
                    socket
                        .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .unwrap();
                } else {
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                        .unwrap();
                }
            }
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/ping");
        let opts = test_options(false, None, None);
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert_eq!(bytes, b"ok");
    }

    #[tokio::test]
    async fn fails_fast_on_non_retryable_404_and_403() {
        for status in ["404 Not Found", "403 Forbidden"] {
            let expected_code: u16 = status[..3].parse().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_clone = hits.clone();

            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let _ = read_http_request(&mut socket);
                hits_clone.fetch_add(1, Ordering::SeqCst);
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                socket.write_all(resp.as_bytes()).unwrap();
            });

            let client = reqwest::Client::new();
            let url = format!("http://{addr}/item");
            let opts = test_options(false, None, None);
            let err = download_to_vec(&client, &url, &opts, |_| {})
                .await
                .unwrap_err();
            server.join().unwrap();
            assert_eq!(hits.load(Ordering::SeqCst), 1);
            assert_eq!(err, DownloadError::HttpStatus(expected_code));
        }
    }

    #[tokio::test]
    async fn resumes_truncated_stream_with_range_and_if_range() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let req1 = read_http_request(&mut s1);
            assert!(req1.to_ascii_lowercase().contains("user-agent: prism-test/1.0"));
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nhello ",
            )
            .unwrap();
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            let req2 = read_http_request(&mut s2).to_ascii_lowercase();
            assert!(req2.contains("range: bytes=6-"));
            assert!(req2.contains("if-range: \"v1\""));
            s2.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 6-11/12\r\nContent-Length: 6\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nworld!",
            )
            .unwrap();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/file");
        let opts = test_options(false, None, None);
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(bytes, b"hello world!");
    }

    #[tokio::test]
    async fn unverified_download_restarts_without_range() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n12345")
                .unwrap();
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            let req2 = read_http_request(&mut s2).to_ascii_lowercase();
            assert!(!req2.contains("range:"));
            s2.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n1234567890",
            )
            .unwrap();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/unverified");
        let opts = test_options(false, None, None);
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(bytes, b"1234567890");
    }

    #[tokio::test]
    async fn resets_sink_and_refreshes_etag_on_200_fallback() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nold12",
            )
            .unwrap();
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            let req2 = read_http_request(&mut s2).to_ascii_lowercase();
            assert!(req2.contains("range: bytes=5-"));
            assert!(req2.contains("if-range: \"v1\""));
            s2.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nETag: \"v2\"\r\nConnection: close\r\n\r\nnew1",
            )
            .unwrap();
            drop(s2);

            let (mut s3, _) = listener.accept().unwrap();
            let req3 = read_http_request(&mut s3).to_ascii_lowercase();
            assert!(req3.contains("range: bytes=4-"));
            assert!(req3.contains("if-range: \"v2\""));
            s3.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-7/8\r\nContent-Length: 4\r\nETag: \"v2\"\r\nConnection: close\r\n\r\n2345",
            )
            .unwrap();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/fallback");
        let opts = test_options(false, None, None);
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(bytes, b"new12345");
    }

    #[tokio::test]
    async fn rejects_mismatched_206_and_recovers_or_fails() {
        // Case A: mismatched 206 resets sink and next attempt restarts cleanly with 200.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nabcde",
            )
            .unwrap();
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            let req2 = read_http_request(&mut s2).to_ascii_lowercase();
            assert!(req2.contains("range: bytes=5-"));
            // Bad start offset (4 instead of 5)
            s2.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-9/10\r\nContent-Length: 6\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nXXXXXX",
            )
            .unwrap();
            drop(s2);

            let (mut s3, _) = listener.accept().unwrap();
            let req3 = read_http_request(&mut s3).to_ascii_lowercase();
            assert!(!req3.contains("range:"));
            s3.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nabcdefghij",
            )
            .unwrap();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/recover");
        let opts = test_options(false, None, None);
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(bytes, b"abcdefghij");

        // Case B: persistent bad 206 fails and leaves sink clean (never mixes wrong offset).
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = std::thread::spawn(move || {
            for i in 0..4 {
                let (mut sock, _) = listener2.accept().unwrap();
                let _ = read_http_request(&mut sock);
                if i % 2 == 0 {
                    sock.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nabcde",
                    )
                    .unwrap();
                } else {
                    sock.write_all(
                        b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 9-9/10\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz",
                    )
                    .unwrap();
                }
            }
        });

        let url2 = format!("http://{addr2}/bad-206");
        let opts2 = test_options(true, None, None);
        let err = download_to_vec(&client, &url2, &opts2, |_| {})
            .await
            .unwrap_err();
        server2.join().unwrap();
        assert!(matches!(err, DownloadError::Network(_)));
    }

    #[tokio::test]
    async fn resumes_when_server_closes_cleanly_before_content_length() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nhello ",
            )
            .unwrap();
            drop(s1);

            // Second response omits Content-Length on 206 and closes cleanly after 3 bytes -> !stream_failed but < expected_total
            let (mut s2, _) = listener.accept().unwrap();
            let req2 = read_http_request(&mut s2).to_ascii_lowercase();
            assert!(req2.contains("range: bytes=6-"));
            s2.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 6-11/12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nwor",
            )
            .unwrap();
            drop(s2);

            let (mut s3, _) = listener.accept().unwrap();
            let req3 = read_http_request(&mut s3).to_ascii_lowercase();
            assert!(req3.contains("range: bytes=9-"));
            s3.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 9-11/12\r\nContent-Length: 3\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nld!",
            )
            .unwrap();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/short-eof");
        let opts = test_options(false, None, None);
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(bytes, b"hello world!");
    }

    #[tokio::test]
    async fn handles_416_complete_and_invalid_range() {
        // Case A: 416 with matching total completes cleanly.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            // Chunked body without final 0-chunk triggers stream error after writing all 6 bytes.
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n6\r\nhello!\r\n",
            )
            .unwrap();
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            let req2 = read_http_request(&mut s2).to_ascii_lowercase();
            assert!(req2.contains("range: bytes=6-"));
            s2.write_all(
                b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */6\r\nETag: \"v1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/416-done");
        let opts = test_options(false, None, None);
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(bytes, b"hello!");

        // Case B: 416 with mismatching total resets and restarts from 0.
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = std::thread::spawn(move || {
            let (mut s1, _) = listener2.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nhello ",
            )
            .unwrap();
            drop(s1);

            let (mut s2, _) = listener2.accept().unwrap();
            let _ = read_http_request(&mut s2);
            s2.write_all(
                b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */12\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
            drop(s2);

            let (mut s3, _) = listener2.accept().unwrap();
            let req3 = read_http_request(&mut s3).to_ascii_lowercase();
            assert!(!req3.contains("range:"));
            s3.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nhello world!",
            )
            .unwrap();
        });

        let url2 = format!("http://{addr2}/416-reset");
        let bytes2 = download_to_vec(&client, &url2, &opts, |_| {}).await.unwrap();
        server2.join().unwrap();
        assert_eq!(bytes2, b"hello world!");
    }

    #[tokio::test]
    async fn progress_resets_consecutive_retry_budget() {
        let segment = 65 * 1024usize;
        let segments = 5usize;
        let payload: Vec<u8> = (0..(segment * segments)).map(|i| (i % 251) as u8).collect();
        let payload_clone = payload.clone();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for idx in 0..segments {
                let (mut sock, _) = listener.accept().unwrap();
                let req = read_http_request(&mut sock).to_ascii_lowercase();
                let start = idx * segment;
                let end = start + segment;
                if idx == 0 {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nETag: \"big\"\r\nConnection: close\r\n\r\n",
                        payload_clone.len()
                    );
                    sock.write_all(hdr.as_bytes()).unwrap();
                    sock.write_all(&payload_clone[start..end]).unwrap();
                } else {
                    assert!(req.contains(&format!("range: bytes={start}-")));
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nETag: \"big\"\r\nConnection: close\r\n\r\n",
                        start,
                        payload_clone.len() - 1,
                        payload_clone.len(),
                        payload_clone.len() - start
                    );
                    sock.write_all(hdr.as_bytes()).unwrap();
                    sock.write_all(&payload_clone[start..end]).unwrap();
                }
            }
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/big");
        // With max_consecutive_retries = 3 (4 attempts without progress), 5 segments only succeed if progress resets retry count.
        let opts = DownloadOptions {
            max_total_attempts: 8,
            ..test_options(false, None, None)
        };
        let bytes = download_to_vec(&client, &url, &opts, |_| {}).await.unwrap();
        server.join().unwrap();
        assert_eq!(bytes, payload);
    }

    #[tokio::test]
    async fn enforces_max_bytes_limit() {
        // Case A: Content-Length exceeds max_bytes
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n")
                .unwrap();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/too-big-header");
        let opts = test_options(false, Some(32), None);
        let err = download_to_vec(&client, &url, &opts, |_| {})
            .await
            .unwrap_err();
        server.join().unwrap();
        assert_eq!(err, DownloadError::TooLarge { limit: 32 });

        // Case B: Streaming chunks exceed max_bytes when Content-Length is absent
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = std::thread::spawn(move || {
            let (mut s1, _) = listener2.accept().unwrap();
            let _ = read_http_request(&mut s1);
            let body = "a".repeat(64);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                body.len(),
                body
            );
            let _ = s1.write_all(resp.as_bytes());
        });

        let url2 = format!("http://{addr2}/too-big-stream");
        let err2 = download_to_vec(&client, &url2, &opts, |_| {})
            .await
            .unwrap_err();
        server2.join().unwrap();
        assert_eq!(err2, DownloadError::TooLarge { limit: 32 });
    }

    #[tokio::test]
    async fn cancel_token_aborts_backoff_and_stream() {
        // Case A: Cancel during retry backoff
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(
                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        });

        let cancel = CancelToken::new();
        let cancel_bg = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel_bg.cancel();
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/cancel-backoff");
        let opts = DownloadOptions {
            backoff_base: Duration::from_secs(30),
            ..test_options(false, None, Some(&cancel))
        };
        let started = Instant::now();
        let err = download_to_vec(&client, &url, &opts, |_| {})
            .await
            .unwrap_err();
        server.join().unwrap();
        assert_eq!(err, DownloadError::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(2));

        // Case B: Cancel mid-stream while server stalls
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let server2 = std::thread::spawn(move || {
            let (mut s1, _) = listener2.accept().unwrap();
            let _ = read_http_request(&mut s1);
            let _ = s1.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nhi");
            let _ = done_rx.recv_timeout(Duration::from_secs(5));
        });

        let cancel2 = CancelToken::new();
        let cancel2_bg = cancel2.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel2_bg.cancel();
        });

        let url2 = format!("http://{addr2}/cancel-stream");
        let opts2 = DownloadOptions {
            chunk_timeout: Duration::from_secs(30),
            ..test_options(false, None, Some(&cancel2))
        };
        let started2 = Instant::now();
        let err2 = download_to_vec(&client, &url2, &opts2, |_| {})
            .await
            .unwrap_err();
        let _ = done_tx.send(());
        server2.join().unwrap();
        assert_eq!(err2, DownloadError::Cancelled);
        assert!(started2.elapsed() < Duration::from_secs(2));
    }
}
