//! Links the prebuilt libghostty-vt that `fetch-ghostty.sh` puts into `vendor/`.
fn main() {
    let root = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    println!("cargo:rustc-link-search=native={root}/vendor/ghostty-vt.xcframework/macos-arm64_x86_64");
    println!("cargo:rustc-link-lib=static=ghostty-vt");
    println!("cargo:rustc-link-lib=c++");
    println!("cargo:rerun-if-changed=build.rs");
}
