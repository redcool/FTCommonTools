// ft-naga-cli — FTEngine / FTCommonTools 离线 Rust Naga 着色器交叉编译核（WGSL -> GLSL 300 es / HLSL / MSL）。
use naga::valid::{Capabilities, ValidationFlags, Validator};
use std::io::{self, Read};

fn parse_stage(s: &str) -> Result<naga::ShaderStage, String> {
    match s {
        "vertex" => Ok(naga::ShaderStage::Vertex),
        "fragment" => Ok(naga::ShaderStage::Fragment),
        "compute" => Ok(naga::ShaderStage::Compute),
        _ => Err(format!("Unsupported stage: {s}")),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut target = String::from("glsl300");
    let mut stage_str = String::from("fragment");
    let mut entry = String::from("fsMain");
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--target" if i + 1 < args.len() => { target = args[i + 1].clone(); i += 2; }
            "--stage" if i + 1 < args.len() => { stage_str = args[i + 1].clone(); i += 2; }
            "--entry" if i + 1 < args.len() => { entry = args[i + 1].clone(); i += 2; }
            _ => { i += 1; }
        }
    }

    let mut wgsl_src = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut wgsl_src) {
        eprintln!("Failed to read WGSL stdin: {e}");
        std::process::exit(2);
    }

    let module = match naga::front::wgsl::parse_str(&wgsl_src) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("WGSL parse error:\n{}", e.emit_to_string(&wgsl_src));
            std::process::exit(3);
        }
    };

    let info = match Validator::new(ValidationFlags::all(), Capabilities::all()).validate(&module) {
        Ok(inf) => inf,
        Err(e) => {
            eprintln!("Naga validation error: {e}");
            std::process::exit(4);
        }
    };

    let out_code = match target.as_str() {
        "glsl300" | "glsl" => {
            let stage = match parse_stage(&stage_str) {
                Ok(st) => st,
                Err(e) => { eprintln!("{e}"); std::process::exit(5); }
            };
            let mut out = String::new();
            let opts = naga::back::glsl::Options {
                version: naga::back::glsl::Version::Embedded { version: 300, is_webgl: true },
                writer_flags: naga::back::glsl::WriterFlags::ADJUST_COORDINATE_SPACE,
                ..Default::default()
            };
            let pipe = naga::back::glsl::PipelineOptions {
                shader_stage: stage,
                entry_point: entry,
                multiview: None,
            };
            let policies = naga::proc::BoundsCheckPolicies::default();
            let mut writer = match naga::back::glsl::Writer::new(&mut out, &module, &info, &opts, &pipe, policies) {
                Ok(w) => w,
                Err(e) => { eprintln!("GLSL writer init error: {e}"); std::process::exit(6); }
            };
            if let Err(e) = writer.write() {
                eprintln!("GLSL write error: {e}");
                std::process::exit(7);
            }
            out
        }
        "hlsl" => {
            let mut out = String::new();
            let opts = naga::back::hlsl::Options::default();
            let mut writer = naga::back::hlsl::Writer::new(&mut out, &opts);
            if let Err(e) = writer.write(&module, &info, None) {
                eprintln!("HLSL write error: {e}");
                std::process::exit(8);
            }
            out
        }
        "msl" => {
            let opts = naga::back::msl::Options::default();
            let pipe = naga::back::msl::PipelineOptions::default();
            match naga::back::msl::write_string(&module, &info, &opts, &pipe) {
                Ok((code, _)) => code,
                Err(e) => { eprintln!("MSL write error: {e}"); std::process::exit(9); }
            }
        }
        other => {
            eprintln!("Unknown target: {other}");
            std::process::exit(10);
        }
    };
    print!("{out_code}");
}
