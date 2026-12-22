#[cfg(not(target_os = "android"))]
fn main() -> std::process::ExitCode {
    let mut args = std::env::args_os().skip(1);
    let result = match (args.next(), args.next(), args.next()) {
        (Some(store), app, None) => dsh_shell_core::serve_stdio(store.into(), app.map(Into::into)),
        _ => Err("usage: dsh-shell-core /absolute/path/state.json [/absolute/path/to/app]".into()),
    };
    if let Err(error) = result {
        eprintln!("{error}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(target_os = "android")]
fn main() {}
