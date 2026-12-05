"""Compile the carried trait and forwarding method with and without Linux cfg.

Use the host Rust standard library for this narrow probe; no foreign target or
linker is needed. Source items (including their cfgs) come from both adapters.
"""

import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


def descriptor(source: str) -> str:
    match = re.search(
        r"((?:    #\[[^\n]+\]\n)*    fn checkpoint_descriptor\([^\n]+\n.*?\n    })",
        source,
        re.DOTALL,
    )
    if match is None:
        raise ValueError("checkpoint descriptor definition not found")
    return match[1].replace('target_os = "linux"', "checkpoint_linux")


def assert_descriptor_cfg(engine: Path, adapter: Path) -> None:
    engine_method = descriptor((engine / "core/io/mod.rs").read_text())
    adapter_method = descriptor(adapter.read_text())
    source = f"""
#![allow(dead_code, unused_imports)]
use std::{{fs, sync::Arc}};
trait File {{
{engine_method}
}}
struct ObservedFile(Arc<dyn File>);
impl File for ObservedFile {{
{adapter_method}
}}
#[cfg(checkpoint_linux)]
#[test]
fn descriptor_forwards_the_same_arc() {{
    struct Backend(Arc<fs::File>);
    impl File for Backend {{
        fn checkpoint_descriptor(&self) -> Option<Arc<fs::File>> {{
            Some(self.0.clone())
        }}
    }}
    let fd = Arc::new(fs::File::open("input.rs").unwrap());
    let observed = ObservedFile(Arc::new(Backend(fd.clone())));
    assert!(Arc::ptr_eq(&fd, &observed.checkpoint_descriptor().unwrap()));
}}
"""
    with tempfile.TemporaryDirectory(dir=os.environ["TMPDIR"]) as work:
        path = Path(work)
        (path / "input.rs").write_text(source)
        print("checkpoint descriptor: non-Linux cfg compile", flush=True)
        subprocess.run(["rustc", "--test", "input.rs"], cwd=path, check=True)
        print("checkpoint descriptor: Linux cfg forwards same Arc", flush=True)
        subprocess.run(
            ["rustc", "--test", "--cfg", "checkpoint_linux", "input.rs"],
            cwd=path,
            check=True,
        )
        subprocess.run(["./input"], cwd=path, check=True)


if __name__ == "__main__":
    assert_descriptor_cfg(Path(sys.argv[1]), Path(sys.argv[2]))
