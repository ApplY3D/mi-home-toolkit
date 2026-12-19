use crate::{HttpRequest, HttpTransport, ReqwestTransport, TransportError};
use flate2::{write::GzEncoder, Compression};
use std::io::Write;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

const LIMIT: usize = 64 * 1024;

fn gzip(body: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(body).unwrap();
    encoder.finish().unwrap()
}

// One loopback exchange. Returns the request's Accept-Encoding as well.
async fn exchange(
    ask: bool,
    encoding: &str,
    body: Vec<u8>,
) -> (Result<Vec<u8>, TransportError>, Option<String>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/instances", listener.local_addr().unwrap());
    let encoding = encoding.to_owned();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut asked = None;
        let mut lines = BufReader::new(&mut stream).lines();
        while let Some(line) = lines.next_line().await.unwrap() {
            if line.is_empty() {
                break;
            }
            if let Some(value) = line.to_ascii_lowercase().strip_prefix("accept-encoding:") {
                asked = Some(value.trim().to_owned());
            }
        }
        let head = format!(
            "HTTP/1.1 200 OK\r\n{encoding}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(head.as_bytes()).await.unwrap();
        let _ = stream.write_all(&body).await;
        asked
    });
    let mut request = HttpRequest::get(&url);
    request.response_limit = Some(LIMIT);
    if ask {
        request = request.header("Accept-Encoding", "gzip");
    }
    // Loopback only, even if this computer has a proxy.
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let result = ReqwestTransport { client }.execute(request).await;
    (result.map(|r| r.body), server.await.unwrap())
}

#[tokio::test]
async fn compressed_public_downloads_are_exact_and_bounded_after_decoding() {
    let text = "{\"model\":\"dummy.light.demo\"}".repeat(1000).into_bytes();
    let packed = gzip(&text);
    assert!(packed.len() * 20 < text.len());
    let header = "Content-Encoding: gzip\r\n";
    let (body, asked) = exchange(true, header, packed.clone()).await;
    assert_eq!(body.unwrap(), text);
    assert_eq!(asked.as_deref(), Some("gzip"));
    // A server may ignore the request.
    assert_eq!(exchange(true, "", text.clone()).await.0.unwrap(), text);

    // A small body cannot expand past the limit, and damage never passes.
    let edge = gzip(&vec![b' '; LIMIT]);
    assert_eq!(exchange(true, header, edge).await.0.unwrap().len(), LIMIT);
    let mut corrupt = packed.clone();
    let checksum = corrupt.len() - 8;
    corrupt[checksum] ^= 1;
    for body in [
        gzip(&vec![b' '; LIMIT + 1]),
        packed[..packed.len() - 9].to_vec(),
        corrupt,
        text.clone(),
    ] {
        assert!(matches!(
            exchange(true, header, body).await.0,
            Err(TransportError::Response)
        ));
    }
    let other = exchange(true, "Content-Encoding: br\r\n", text.clone()).await;
    assert!(matches!(other.0, Err(TransportError::Response)));
}

#[tokio::test]
async fn other_requests_neither_ask_for_nor_decode_compression() {
    let packed = gzip(b"signed");
    let (body, asked) = exchange(false, "Content-Encoding: gzip\r\n", packed.clone()).await;
    assert_eq!((body.unwrap(), asked), (packed, None));
}
