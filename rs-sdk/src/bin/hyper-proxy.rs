use hypercli_sdk::host_access::{
    run_computer_worker, run_share_worker, Binary, ComputerRequest, ComputerScope, ComputerVerb,
    ConnectRequest, ExecFailure, ExecRequest, ExecResult, HostPublisher, HostPublisherEvent,
    HostRuntime, OwnerControl, Resource,
};
use std::num::{NonZeroU16, NonZeroU32};
use tracing_subscriber::{filter::filter_fn, prelude::*, EnvFilter};
use url::Url;
use uuid::Uuid;

const USAGE: &str = "hyper-proxy serve HOST\nhyper-proxy requests\nhyper-proxy approve --request ID | -r ID\nhyper-proxy connect HANDLE PORT [LOCAL-PORT]\nhyper-proxy exec EXPOSURE [--stdin] [--json]\nhyper-proxy computer EXPOSURE --verb VERB [--arguments JSON]\nhyper-proxy ls\nhyper-proxy HOST AGENT_UUID connect PORT\nhyper-proxy HOST AGENT_UUID exec [--cwd DIR] [--timeout SECONDS] [--stdin] -- PROGRAM [ARG...]\nhyper-proxy HOST AGENT_UUID computer --verbs VERB[,VERB...] [--scope window|app|desktop] [--duration SECONDS] --max-actions N [--screenshots]";

/// Verbs that name a mode, including reserved future modes (`cdp`, `update`).
/// Dispatch is verb-first, so a host handle equal to one of these words can
/// never be published; the guard rejects it loudly instead.
const RESERVED: &[&str] = &[
    "serve", "requests", "approve", "allow", "publish", "connect", "exec", "computer", "cdp", "ls",
    "update", "help", "version",
];

fn reserved(word: &str) -> bool {
    RESERVED.contains(&word)
}

/// The loud failure both reserved-handle guards share: a host handle equal
/// to a hyper-proxy verb would be misparsed as a mode, so it is rejected
/// instead.
fn reserved_handle(word: &str) -> Box<dyn std::error::Error> {
    format!(
        "host handle '{word}' is reserved: it collides with a hyper-proxy verb; rename the device handle"
    )
    .into()
}

fn endpoint() -> Result<OwnerControl, Box<dyn std::error::Error>> {
    match std::env::var("HYPER_OWNER_CONTROL_INSTANCE") {
        Ok(id) => Ok(OwnerControl::named(id.parse()?)),
        Err(std::env::VarError::NotPresent) => Ok(OwnerControl::default()),
        Err(error) => Err(error.into()),
    }
}

fn operation(args: &[String]) -> Result<Resource, &'static str> {
    if let [kind, port] = args {
        if kind == "connect" {
            return Ok(Resource::Connect {
                port: port.parse().map_err(|_| USAGE)?,
            });
        }
    }
    if args.first().map(String::as_str) == Some("computer") {
        let mut args = args[1..].iter();
        let mut verbs: Option<Vec<ComputerVerb>> = None;
        let mut scope = ComputerScope::Desktop;
        let mut duration_seconds = NonZeroU16::new(300).unwrap();
        let mut max_actions: Option<u32> = None;
        let mut screenshots = false;
        loop {
            match args.next().map(String::as_str) {
                Some("--verbs") => {
                    let raw = args.next().ok_or(USAGE)?;
                    verbs = Some(
                        raw.split(',')
                            .map(|verb| verb.trim().parse::<ComputerVerb>())
                            .collect::<Result<Vec<_>, _>>()
                            .map_err(|_| USAGE)?,
                    );
                }
                Some("--scope") => {
                    scope = args.next().ok_or(USAGE)?.parse().map_err(|_| USAGE)?;
                }
                Some("--duration") => {
                    duration_seconds = args
                        .next()
                        .ok_or(USAGE)?
                        .parse::<NonZeroU16>()
                        .map_err(|_| USAGE)?;
                }
                Some("--max-actions") => {
                    max_actions = Some(args.next().ok_or(USAGE)?.parse().map_err(|_| USAGE)?);
                }
                Some("--screenshots") => screenshots = true,
                Some(_other) => return Err(USAGE),
                None => break,
            }
        }
        let verbs = verbs.ok_or(USAGE)?;
        let max_actions = max_actions.ok_or(USAGE)?;
        let max_actions = NonZeroU32::new(max_actions).ok_or(USAGE)?;
        if duration_seconds.get() > 300 {
            return Err(USAGE);
        }
        hypercli_sdk::host_access::validate_computer(&verbs, duration_seconds, max_actions)
            .map_err(|_| USAGE)?;
        return Ok(Resource::Computer {
            verbs,
            scope,
            duration_seconds,
            max_actions,
            screenshots,
        });
    }
    if args.first().map(String::as_str) != Some("exec") {
        return Err(USAGE);
    }
    let mut args = args[1..].iter();
    let mut cwd = None;
    let mut timeout_seconds = NonZeroU16::new(30).unwrap();
    let mut piped_stdin = false;
    loop {
        match args.next().map(String::as_str) {
            Some("--cwd") => cwd = Some(args.next().ok_or(USAGE)?.clone()),
            Some("--timeout") => {
                timeout_seconds = args.next().ok_or(USAGE)?.parse().map_err(|_| USAGE)?
            }
            Some("--stdin") => piped_stdin = true,
            Some("--") => break,
            _ => return Err(USAGE),
        }
    }
    let argv: Vec<_> = args.cloned().collect();
    if argv.first().is_none_or(String::is_empty) || timeout_seconds.get() > 300 {
        return Err(USAGE);
    }
    Ok(Resource::Exec {
        argv,
        cwd,
        timeout_seconds,
        piped_stdin,
    })
}

/// JSON escapes C0 controls. Escape all non-ASCII characters too so
/// untrusted argv or handles cannot inject C1 or bidi controls into a terminal.
fn terminal_safe(value: &str) -> String {
    let mut safe = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch.is_ascii() && !ch.is_control() {
            safe.push(ch);
        } else {
            for unit in ch.encode_utf16(&mut [0; 2]) {
                safe.push_str(&format!("\\u{unit:04x}"));
            }
        }
    }
    safe
}

/// Agent-side client modes run inside a hosted runtime: the runner supplies
/// the key and the proof, and the ACP socket's query belongs to ACP, never to
/// its sibling host relay.
fn hosted_runtime() -> Result<HostRuntime, Box<dyn std::error::Error>> {
    let credential = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| format!("Hosted runtime required: {name} is missing"))
    };
    let bearer = credential("HYPER_AGENTS_API_KEY")?;
    let proof = credential("HYPER_HOST_RUNTIME_PROOF")?;
    let base = match std::env::var("HYPER_ACP_WS_URL") {
        Ok(value) if !value.trim().is_empty() => {
            let mut url: Url = value
                .trim()
                .parse()
                .map_err(|_| "HYPER_ACP_WS_URL is not a valid URL")?;
            url.set_query(None);
            url.set_fragment(None);
            url
        }
        _ => hypercli_sdk::discover_agents_ws_url()?,
    };
    Ok(HostRuntime::new(
        base,
        bearer.as_str().into(),
        proof.as_str().into(),
    ))
}

/// True for an interrupt (SIGINT), false for a terminate (SIGTERM). Client
/// modes are foreground processes owned by their invoking shell; either
/// signal tears down the control connection and the forward.
#[cfg(unix)]
async fn wait_for_shutdown() -> bool {
    match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        Ok(mut terminate) => tokio::select! {
            _ = tokio::signal::ctrl_c() => true,
            _ = terminate.recv() => false,
        },
        Err(_) => tokio::signal::ctrl_c().await.is_ok(),
    }
}

#[cfg(not(unix))]
async fn wait_for_shutdown() -> bool {
    tokio::signal::ctrl_c().await.is_ok()
}

/// A negative remote status is a Unix signal: report 128 + signal like the TS
/// CLI (`128 - exitCode`); anything unmappable exits 1.
fn exit_status(exit: i32) -> i32 {
    let status = if exit < 0 { 128 - exit } else { exit };
    if (0..=255).contains(&status) {
        status
    } else {
        1
    }
}

fn exec_failure_reason(failure: &ExecFailure) -> &'static str {
    match failure {
        ExecFailure::Unavailable {} => "unavailable",
        ExecFailure::LaunchFailed {} => "launch_failed",
        ExecFailure::TimedOut {} => "timed_out",
        ExecFailure::Stopped {} => "stopped",
        ExecFailure::TransportFailed {} => "transport_failed",
        ExecFailure::Unknown {} => "unknown",
    }
}

/// Read all of stdin before claiming, bounded like the TS CLI's
/// `collectExecStdin`.
async fn read_stdin() -> Result<Binary, Box<dyn std::error::Error>> {
    const MAX_STDIN: usize = 262_144;
    let mut collected = Vec::new();
    let mut chunk = vec![0u8; 16_384];
    let mut stdin = tokio::io::stdin();
    loop {
        let read = tokio::io::AsyncReadExt::read(&mut stdin, &mut chunk).await?;
        if read == 0 {
            break;
        }
        if collected.len() + read > MAX_STDIN {
            return Err("host exec stdin exceeds the 262144-byte limit".into());
        }
        collected.extend_from_slice(&chunk[..read]);
    }
    Ok(Binary(collected))
}

/// Foreground forward owned by the invoking shell. SIGINT tears it down with
/// exit 130 and SIGTERM with 0; loss of control reports an error instead.
async fn client_connect(args: &[String]) -> Result<i32, Box<dyn std::error::Error>> {
    let host = args[1].clone();
    let port: NonZeroU16 = args[2].parse().map_err(|_| USAGE)?;
    let local_port = match args.get(3) {
        Some(raw) => Some(raw.parse::<NonZeroU16>().map_err(|_| USAGE)?),
        None => None,
    };
    let runtime = hosted_runtime()?;
    let forward = match runtime
        .connect(ConnectRequest {
            host,
            port,
            local_port,
        })
        .await
    {
        Ok(forward) => forward,
        Err(error) => {
            eprintln!("host connect: {error}");
            return Ok(1);
        }
    };
    println!("{}", forward.address);
    let mut closed = tokio::spawn(async move { forward.closed().await });
    tokio::select! {
        interrupted = wait_for_shutdown() => {
            closed.abort();
            let _ = closed.await;
            Ok(if interrupted { 130 } else { 0 })
        }
        result = &mut closed => match result {
            Ok(Ok(())) => Ok(0),
            Ok(Err(error)) => {
                eprintln!("host connect: {error}");
                Ok(1)
            }
            Err(error) => Err(format!("host connect: {error}").into()),
        },
    }
}

/// One-shot consumption. The remote exit status becomes this process's exit
/// status; terminal failures exit 1 after a stderr reason.
async fn client_exec(args: &[String]) -> Result<i32, Box<dyn std::error::Error>> {
    let mut exposure: Option<Uuid> = None;
    let mut piped_stdin = false;
    let mut json = false;
    for argument in &args[1..] {
        match argument.as_str() {
            "--stdin" => piped_stdin = true,
            "--json" => json = true,
            raw => {
                let id: Uuid = raw.parse().map_err(|_| USAGE)?;
                if exposure.replace(id).is_some() {
                    return Err(USAGE.into());
                }
            }
        }
    }
    let exposure = exposure.ok_or(USAGE)?;
    let runtime = hosted_runtime()?;
    let stdin = if piped_stdin {
        Some(read_stdin().await?)
    } else {
        None
    };
    let mut consumption =
        tokio::spawn(async move { runtime.exec(ExecRequest { exposure, stdin }).await });
    let result = tokio::select! {
        interrupted = wait_for_shutdown() => {
            consumption.abort();
            let _ = consumption.await;
            return Ok(if interrupted { 130 } else { 0 });
        }
        result = &mut consumption => match result {
            Ok(result) => result,
            Err(error) => return Err(format!("host exec: {error}").into()),
        },
    };
    let result = match result {
        Ok(result) => result,
        Err(error) => {
            eprintln!("host exec: {error}");
            return Ok(1);
        }
    };
    match result {
        ExecResult::Exited {
            exit,
            stdout,
            stderr,
        } => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "exitCode": exit,
                        "stdoutBase64": String::from(stdout),
                        "stderrBase64": String::from(stderr),
                    })
                );
            } else {
                use std::io::Write as _;
                std::io::stdout().write_all(&stdout.0)?;
                std::io::stderr().write_all(&stderr.0)?;
                std::io::stdout().flush()?;
            }
            Ok(exit_status(exit))
        }
        ExecResult::Failed(failure) => {
            eprintln!("host exec: {}", exec_failure_reason(&failure));
            Ok(1)
        }
    }
}

/// One-shot observe consumption, exec-shaped: claim, pair, one observe, the
/// carriage reply as JSON on stdout, then exit. Terminal failures exit 1
/// after a stderr reason.
async fn client_computer(args: &[String]) -> Result<i32, Box<dyn std::error::Error>> {
    let mut exposure: Option<Uuid> = None;
    let mut verb: Option<ComputerVerb> = None;
    let mut arguments = serde_json::Value::Null;
    let mut rest = args[1..].iter();
    while let Some(argument) = rest.next() {
        match argument.as_str() {
            "--verb" => {
                verb = Some(rest.next().ok_or(USAGE)?.parse().map_err(
                    |_| "unknown observe verb: use get_window_state, list_windows, list_apps or verify_state",
                )?);
            }
            "--arguments" => {
                arguments = serde_json::from_str(rest.next().ok_or(USAGE)?)
                    .map_err(|_| "observe arguments must be a JSON object")?;
                if !arguments.is_null() && !arguments.is_object() {
                    return Err("observe arguments must be a JSON object".into());
                }
            }
            raw => {
                let id: Uuid = raw.parse().map_err(|_| USAGE)?;
                if exposure.replace(id).is_some() {
                    return Err(USAGE.into());
                }
            }
        }
    }
    let exposure = exposure.ok_or(USAGE)?;
    let runtime = hosted_runtime()?;
    let verb = verb.ok_or("computer observe requires --verb")?;
    let mut consumption = tokio::spawn(async move {
        match runtime.computer(ComputerRequest { exposure }).await {
            Err(error) => (Err(error), true),
            Ok(mut session) => (session.observe(verb, &arguments).await, false),
        }
    });
    let result = tokio::select! {
        interrupted = wait_for_shutdown() => {
            consumption.abort();
            let _ = consumption.await;
            return Ok(if interrupted { 130 } else { 0 });
        }
        result = &mut consumption => match result {
            Ok(result) => result,
            Err(error) => return Err(format!("host computer: {error}").into()),
        },
    };
    match result {
        (Ok(reply), _) => {
            println!("{}", reply);
            Ok(
                if reply.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
                    0
                } else {
                    1
                },
            )
        }
        (Err(error), claim_failed) => {
            eprintln!("host computer: {error}");
            if claim_failed {
                eprintln!("host computer: the computer grant is unavailable or already consumed");
            }
            Ok(1)
        }
    }
}

/// Mirror of `HostRuntime::list_hosts` (the `hyper host ls` surface): the
/// owner's online publishers. Listing approves nothing.
async fn client_ls() -> Result<i32, Box<dyn std::error::Error>> {
    let runtime = hosted_runtime()?;
    let hosts = match runtime.list_hosts().await {
        Ok(hosts) => hosts,
        Err(error) => {
            eprintln!("host ls: {error}");
            return Ok(1);
        }
    };
    let listing = serde_json::to_string(&serde_json::json!({ "hosts": hosts }))?;
    println!("{}", terminal_safe(&listing));
    Ok(0)
}

/// Agent-side client modes. `None` when the arguments are not one of them.
async fn client_mode(args: &[String]) -> Result<Option<i32>, Box<dyn std::error::Error>> {
    match args.first().map(String::as_str) {
        Some("connect") if args.len() == 3 || args.len() == 4 => {
            Ok(Some(client_connect(args).await?))
        }
        Some("exec") => Ok(Some(client_exec(args).await?)),
        Some("computer") => Ok(Some(client_computer(args).await?)),
        Some("ls") if args.len() == 1 => Ok(Some(client_ls().await?)),
        _ => Ok(None),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--version"] {
        println!("hyper-proxy {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if args == ["--help"] {
        println!("{USAGE}");
        return Ok(());
    }
    // Both the foreground receipt and the worker's binary protocol own stdout.
    // Even at trace level, don't enable transport logs containing relay frames.
    tracing_subscriber::registry()
        .with(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("hyper_proxy=info")),
        )
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(std::io::stderr)
                .with_filter(filter_fn(|meta| meta.target() == "hyper_proxy")),
        )
        .init();
    if args == ["--share-stdio"] {
        tracing::debug!("share worker started");
        let result = run_share_worker().await;
        tracing::info!(success = result.is_ok(), "share worker stopped");
        result?;
        return Ok(());
    }
    if args == ["--computer-stdio"] {
        tracing::debug!("computer worker started");
        let result = run_computer_worker().await;
        tracing::info!(success = result.is_ok(), "computer worker stopped");
        result?;
        return Ok(());
    }
    if args == ["requests"] {
        let requests = serde_json::to_string(&endpoint()?.requests().await?)?;
        println!("{}", terminal_safe(&requests));
        return Ok(());
    }
    // `approve --request ID` (short `-r ID`) is the owner surface;
    // `allow --request ID` stays as a hidden compat alias.
    if let [cmd, flag, id] = args.as_slice() {
        if (cmd == "approve" && (flag == "--request" || flag == "-r"))
            || (cmd == "allow" && flag == "--request")
        {
            endpoint()?.allow(id.parse()?).await?;
            println!("approved");
            return Ok(());
        }
    }
    match args.as_slice() {
        [cmd, host] if cmd == "serve" => {
            if reserved(host.as_str()) {
                return Err(reserved_handle(host));
            }
            let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let mut publisher = HostPublisher::register_with_helper(
                hypercli_sdk::discover_agents_ws_url()?,
                hypercli_sdk::discover_client_config()?.api_key,
                host,
                Some(events),
                std::env::current_exe()?,
            )
            .await?;
            publisher
                .enable_owner_control_after_shutdown(endpoint()?)
                .await?;
            loop {
                tokio::select! {
                    result = tokio::signal::ctrl_c() => { result?; return Ok(()); }
                    event = rx.recv() => if event.is_none() { return Err("publisher disconnected".into()); }
                }
            }
        }
        _ => (),
    }
    // The legacy positional publish form is `HOST AGENT_UUID connect|exec|computer …`.
    // A HOST equal to a reserved verb would be misread as a mode: fail loudly.
    if args.len() >= 3
        && args[1].parse::<Uuid>().is_ok()
        && matches!(args[2].as_str(), "connect" | "exec" | "computer")
        && reserved(args[0].as_str())
    {
        return Err(reserved_handle(args[0].as_str()));
    }
    if let Some(code) = client_mode(&args).await? {
        if code != 0 {
            std::process::exit(code);
        }
        return Ok(());
    }
    // Any other reserved leading word is a malformed mode invocation (or a
    // mode that does not exist yet, such as cdp or update), never a handle.
    if args.first().is_some_and(|word| reserved(word.as_str())) {
        return Err(USAGE.into());
    }
    let [host, agent, rest @ ..] = args.as_slice() else {
        return Err(USAGE.into());
    };
    let agent = Uuid::parse_str(agent)?;
    let resource = operation(rest)?;
    let kind = match &resource {
        Resource::Connect { .. } => "connect",
        Resource::Exec { .. } => "exec",
        Resource::Computer { .. } => "computer",
    };
    let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
    tracing::info!(%agent, "connecting publisher");
    let owner = HostPublisher::register_publish_only_with_helper(
        hypercli_sdk::discover_agents_ws_url()?,
        hypercli_sdk::discover_client_config()?.api_key,
        host,
        events,
        std::env::current_exe()?,
    )
    .await
    .inspect_err(|_| tracing::warn!(%agent, "publisher registration failed"))?;
    tracing::info!(%host, %agent, "publisher connected");
    let publication = owner
        .publish(agent, resource)
        .await
        .inspect_err(|_| tracing::warn!(%agent, kind, "publication failed"))?;
    tracing::info!(%host, %agent, kind, "operation published");
    println!("{}", publication.id);
    loop {
        tokio::select! {
            stop = tokio::signal::ctrl_c() => { stop?; publication.close().await?; tracing::info!("publication withdrawn"); break; }
            event = rx.recv() => match event {
                Some(HostPublisherEvent::Request(notice)) => owner.decline(notice.handle).await?,
                Some(HostPublisherEvent::Claimed {..}) => tracing::info!(%agent, kind, "operation claimed"),
                Some(HostPublisherEvent::Ready {port,..}) => tracing::info!(%agent, %port, "forward ready"),
                Some(HostPublisherEvent::Closed {handle,state}) if handle == publication.id => { tracing::info!(?state, "operation closed"); break; }
                Some(HostPublisherEvent::Expired {handle}) if handle == publication.id => { tracing::info!("publication expired"); break; }
                None => { tracing::warn!(%host, %agent, "publisher disconnected"); return Err("publisher disconnected".into()); }
                _ => (),
            }
        }
    }
    tracing::info!(%host, %agent, "closing publisher");
    Ok(())
}
