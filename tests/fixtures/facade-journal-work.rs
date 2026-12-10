// Native companion for facade-journal-work.test.ts. Compile with rustc against
// the turso_core and serde_json rlibs from `deno task native` (release/deps).
// Set FACADE_JOURNAL_WORK_NATIVE to the resulting executable and run the test.
use std::{env, fs, sync::Arc};
use turso_core::{io::PlatformIO, Database, SqliteDialect, Value};

fn main() {
    let args: Vec<_> = env::args().collect();
    let probes: serde_json::Value = serde_json::from_slice(&fs::read(&args[2]).unwrap()).unwrap();
    let database = Database::open_file(
        Arc::new(PlatformIO::new().unwrap()),
        &args[1],
        Arc::new(SqliteDialect),
    )
    .unwrap();
    let db = database.connect().unwrap();
    let mut failed = false;
    for probe in probes.as_array().unwrap() {
        let name = probe["name"].as_str().unwrap();
        let mut statement = db.prepare(probe["sql"].as_str().unwrap()).unwrap();
        for (i, value) in probe["values"].as_array().unwrap().iter().enumerate() {
            let value = match value {
                serde_json::Value::String(text) => Value::build_text(text.to_string()),
                serde_json::Value::Number(n) => Value::from_i64(n.as_i64().unwrap()),
                serde_json::Value::Null => Value::Null,
                _ => panic!("unsupported bound value: {value}"),
            };
            statement.bind_at((i + 1).try_into().unwrap(), value).unwrap();
        }
        let mut returned = 0;
        statement
            .run_with_row_callback(|_| {
                returned += 1;
                Ok(())
            })
            .unwrap();
        assert_eq!(returned, probe["returned"].as_u64().unwrap(), "{name}");
        let rows_read = statement.metrics().rows_read;
        let expected = match name {
            "record" | "next" | "operation" => 1,
            "directory" => 3,
            "presence" => 0,
            _ => panic!("unknown probe: {name}"),
        };
        println!("{name}: {rows_read} rows read, {returned} returned");
        if rows_read != expected {
            eprintln!("{name}: expected {expected} reads (including indexed rows)");
            failed = true;
        }
    }
    assert!(!failed, "journal reads must not scale with retained history");
}
