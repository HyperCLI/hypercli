use hypercli_sdk::host_access::{
    run_share_worker, HostPublisher, HostPublisherEvent, OwnerControl, Resource,
};
use std::num::NonZeroU16;
use tracing_subscriber::{filter::filter_fn, prelude::*, EnvFilter};
use uuid::Uuid;

const USAGE: &str = "hyper-proxy serve HOST\nhyper-proxy requests\nhyper-proxy allow --request ID\nhyper-proxy HOST AGENT_UUID connect PORT\nhyper-proxy HOST AGENT_UUID exec [--cwd DIR] [--timeout SECONDS] [--stdin] -- PROGRAM [ARG...]";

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

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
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
    if args == ["requests"] {
        let requests = serde_json::to_string(&endpoint()?.requests().await?)?;
        // JSON escapes C0 controls. Escape all non-ASCII characters too so
        // untrusted argv cannot inject C1 or bidi controls into a terminal.
        for ch in requests.chars() {
            if ch.is_ascii() && !ch.is_control() {
                print!("{ch}");
            } else {
                for unit in ch.encode_utf16(&mut [0; 2]) {
                    print!("\\u{unit:04x}");
                }
            }
        }
        println!();
        return Ok(());
    }
    match args.as_slice() {
        [cmd, flag, id] if cmd == "allow" && flag == "--request" => {
            endpoint()?.allow(id.parse()?).await?;
            println!("approved");
            return Ok(());
        }
        [cmd, host] if cmd == "serve" => {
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
    let [host, agent, rest @ ..] = args.as_slice() else {
        return Err(USAGE.into());
    };
    let agent = Uuid::parse_str(agent)?;
    let resource = operation(rest)?;
    let kind = match &resource {
        Resource::Connect { .. } => "connect",
        Resource::Exec { .. } => "exec",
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
