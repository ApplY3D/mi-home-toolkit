// Both targets compile the human-readable routes into two bytes per registry
// row. Only native builds embed the numbered shards.
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::Read,
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Location {
    version: u32,
    shard: String,
    line: usize,
}

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn compile_routes(dir: &Path, manifest: &Value) -> Vec<u8> {
    let json = fs::read(dir.join("routes.json")).unwrap();
    assert!(json.len() <= 10 << 20);
    assert_eq!(manifest["routes"]["bytes"], json.len());
    assert_eq!(manifest["routes"]["unpacked"], json.len());
    assert_eq!(manifest["routes"]["sha256"], sha(&json));
    let routes: BTreeMap<String, Location> = serde_json::from_slice(&json).unwrap();
    assert_eq!(manifest["documents"], routes.len());

    let mut raw = Vec::new();
    brotli_decompressor::Decompressor::new(fs::File::open(dir.join("index.br")).unwrap(), 4096)
        .take((4 << 20) + 1)
        .read_to_end(&mut raw)
        .unwrap();
    assert!(raw.len() <= 4 << 20);
    assert_eq!(manifest["source"], sha(&raw));
    let index: Value = serde_json::from_slice(&raw).unwrap();
    let rows = index["instances"].as_array().unwrap();
    assert_eq!(manifest["rows"], rows.len());
    assert!(rows.len() <= 50_000);
    let mut latest = BTreeMap::new();
    for (i, row) in rows.iter().enumerate() {
        if row.get("status").is_some_and(|s| s != "released") {
            continue;
        }
        let model = row["model"].as_str().unwrap();
        let version = row["version"].as_u64().unwrap();
        let best = latest.entry(model).or_insert((version, i));
        if version == best.0 {
            let previous = &rows[best.1];
            assert_eq!(
                previous["type"], row["type"],
                "Ambiguous release for {model}"
            );
            assert_eq!(previous["ts"], row["ts"], "Ambiguous timestamp for {model}");
        }
        if version > best.0 {
            *best = (version, i);
        }
    }

    let mut lookup = vec![u16::MAX; rows.len()];
    let mut used = vec![false; routes.len()];
    let mut lines = Vec::new();
    for (model, location) in routes {
        let Location {
            version,
            shard,
            line,
        } = location;
        let (expected, row) = latest[model.as_str()];
        assert_eq!(u64::from(version), expected);
        let number: u8 = shard.strip_suffix(".br").unwrap().parse().unwrap();
        assert!(number < 100);
        assert_eq!(shard, format!("{number:02}.br"));
        assert!((1..=512).contains(&line));
        let pos = usize::from(number) * 512 + line - 1;
        assert!(
            pos < used.len() && !used[pos],
            "Invalid or duplicate position for {model}"
        );
        used[pos] = true;
        lookup[row] = u16::try_from(pos).unwrap();
        lines.push(format!(
            r#"  "{model}": {{"version": {version}, "shard": "{shard}", "line": {line}}}"#
        ));
    }
    // Round-trip the canonical source so duplicate JSON keys cannot disappear.
    assert!(
        json == format!("{{\n{}\n}}\n", lines.join(",\n")).as_bytes(),
        "Invalid or duplicate route"
    );
    let bytes: Vec<_> = lookup.into_iter().flat_map(u16::to_be_bytes).collect();
    assert_eq!(manifest["lookup"], sha(&bytes));
    bytes
}

fn main() {
    println!("cargo:rerun-if-changed=../../specs/miot");
    let dir = Path::new("../../specs/miot");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let manifest: Value =
        serde_json::from_slice(&fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    fs::write(out.join("lookup"), compile_routes(dir, &manifest)).unwrap();
    if env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "wasm32" {
        return;
    }
    let mut table = String::from("&[\n");
    for i in 0..manifest["shards"].as_array().unwrap().len() {
        let path = dir.join(format!("{i:02}.br"));
        table.push_str(&format!(
            "include_bytes!({:?}) as &[u8],\n",
            path.canonicalize().unwrap()
        ));
    }
    table.push(']');
    fs::write(out.join("shards.rs"), table).unwrap();
}
