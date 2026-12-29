//! Links the static libghostty-vt that `scripts/build-host.mjs` puts into `vendor/ghostty-vt`.
use std::path::Path;

fn main() {
    let folder = Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("vendor/ghostty-vt");
    let windows = std::env::var("CARGO_CFG_TARGET_OS").unwrap() == "windows";
    let library = folder.join(if windows { "ghostty-vt.lib" } else { "libghostty-vt.a" });
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", library.display());
    if !library.exists() {
        println!("cargo:warning=libghostty-vt is missing: run `node scripts/build-host.mjs` in the repository's root once");
    }
    println!("cargo:rustc-link-search=native={}", folder.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");
    if windows {
        println!("cargo:rustc-link-lib=ntdll");
    }
}
