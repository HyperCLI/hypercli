//! Local product peer shared by the Room receipt tests. Expectations match
//! command fields directly, including raw identifiers, query and body.
use futures_util::{SinkExt, StreamExt};
use mockito::Matcher;
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
};

type Queue = Arc<Mutex<Vec<Reply>>>;
pub struct Server {
    addr: std::net::SocketAddr,
    queue: Queue,
    _runtime: Option<tokio::runtime::Runtime>,
}
struct Reply {
    fields: Value,
    body: Option<Matcher>,
    status: usize,
    data: Value,
    left: Arc<AtomicUsize>,
}
pub struct Builder(Queue, Reply);
pub struct Seen(Arc<AtomicUsize>);
impl Seen {
    pub fn assert(&self) {
        assert_eq!(self.0.load(Ordering::SeqCst), 0)
    }
}
impl Builder {
    pub fn with_body(mut self, body: impl AsRef<str>) -> Self {
        self.1.data = serde_json::from_str(body.as_ref()).unwrap();
        self
    }
    pub fn with_status(mut self, status: usize) -> Self {
        self.1.status = status;
        self
    }
    pub fn match_body(mut self, body: Matcher) -> Self {
        self.1.body = Some(body);
        self
    }
    pub fn expect(self, count: usize) -> Self {
        self.1.left.store(count, Ordering::SeqCst);
        self
    }
    pub fn create(self) -> Seen {
        let seen = Seen(self.1.left.clone());
        self.0.lock().unwrap().push(self.1);
        seen
    }
}
impl Server {
    pub fn new(key: &'static str) -> Self {
        let runtime = tokio::runtime::Handle::try_current().is_err().then(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .enable_all()
                .build()
                .unwrap()
        });
        let guard = runtime.as_ref().map(|rt| rt.enter());
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        let queue: Queue = Default::default();
        let requests = queue.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                #[allow(clippy::result_large_err)]
                let check = |req: &Request, res: Response| {
                    assert_eq!(req.uri().to_string(), "/ws?mode=observe&roomCommands=1");
                    assert_eq!(req.headers()["authorization"], format!("Bearer {key}"));
                    Ok(res)
                };
                let mut socket = accept_hdr_async(stream, check).await.unwrap();
                socket
                    .send(Message::text(r#"{"type":"ready","roomCommands":1}"#))
                    .await
                    .unwrap();
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let request: Value = serde_json::from_str(&text).unwrap();
                    assert_eq!(request["type"], "roomCommand");
                    let response = {
                        let queue = requests.lock().unwrap();
                        let reply = queue
                            .iter()
                            .find(|r| {
                                r.left.load(Ordering::SeqCst) > 0
                                    && r.fields
                                        .as_object()
                                        .unwrap()
                                        .iter()
                                        .all(|(k, v)| request[k] == *v)
                                    && match &r.body {
                                        None => true,
                                        Some(Matcher::Json(body)) => request["body"] == *body,
                                        Some(Matcher::PartialJson(body)) => body
                                            .as_object()
                                            .unwrap()
                                            .iter()
                                            .all(|(k, v)| request["body"][k] == *v),
                                        _ => unreachable!(),
                                    }
                            })
                            .unwrap_or_else(|| panic!("unexpected command {request}"));
                        reply.left.fetch_sub(1, Ordering::SeqCst);
                        json!({"type":"roomResult","requestId":request["requestId"],"op":request["op"],"status":reply.status,"data":reply.data})
                    };
                    socket
                        .send(Message::text(response.to_string()))
                        .await
                        .unwrap();
                }
            }
        });
        drop(guard);
        Self {
            addr,
            queue,
            _runtime: runtime,
        }
    }
    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }
    pub fn mock(&self, fields: Value) -> Builder {
        Builder(
            self.queue.clone(),
            Reply {
                fields,
                body: None,
                status: 200,
                data: Value::Null,
                left: Arc::new(1.into()),
            },
        )
    }
}
