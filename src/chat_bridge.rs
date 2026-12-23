//! Single-flight command bridge between the Shale broker endpoint and the
//! injected `assets/chat-bridge.js` running inside the ChatGPT desktop app.
//! Prompts and assistant responses are transient in memory and never logged.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

pub const CHAT_MODEL_ID: &str = "cp-chat-gpt-6.2-instant";
pub const CHAT_MODEL_LABEL: &str = "Chat/GPT-6.2 Instant";
pub const CHAT_PREFERRED_SLUG: &str = "gpt-6-2-instant";
pub const CHAT_CONTEXT_WINDOW: u64 = 52_815;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatEvent {
    Delta(String),
    Done,
    Error {
        status: u16,
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone)]
pub struct ChatBridgeError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

struct ActiveTurn {
    request_id: String,
    events: mpsc::UnboundedSender<ChatEvent>,
    finished: bool,
}

#[derive(Default)]
struct Inner {
    session_id: u64,
    command_tx: Option<mpsc::UnboundedSender<Value>>,
    active: Option<ActiveTurn>,
}

#[derive(Clone, Default)]
pub struct ChatBridge {
    inner: Arc<Mutex<Inner>>,
}

pub struct ChatSessionGuard {
    bridge: ChatBridge,
    session_id: u64,
}

impl Drop for ChatSessionGuard {
    fn drop(&mut self) {
        let mut inner = self.bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.session_id != self.session_id {
            return;
        }
        inner.command_tx = None;
        if let Some(active) = inner.active.take()
            && !active.finished
        {
            let _ = active.events.send(ChatEvent::Error {
                status: 503,
                code: "chat_bridge_disconnected".to_string(),
                message: "ChatGPT 桌面页面连接已断开".to_string(),
            });
        }
    }
}

pub struct ChatTurnHandle {
    bridge: ChatBridge,
    request_id: String,
    rx: mpsc::UnboundedReceiver<ChatEvent>,
    completed: bool,
}

impl ChatTurnHandle {
    pub async fn recv(&mut self) -> Option<ChatEvent> {
        let event = self.rx.recv().await;
        if matches!(
            event,
            Some(ChatEvent::Done | ChatEvent::Error { .. }) | None
        ) {
            self.completed = true;
        }
        event
    }

    pub fn mark_completed(&mut self) {
        self.completed = true;
    }
}

impl Drop for ChatTurnHandle {
    fn drop(&mut self) {
        let mut inner = self.bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        let is_current = inner
            .active
            .as_ref()
            .is_some_and(|a| a.request_id == self.request_id);
        if is_current {
            inner.active = None;
            if !self.completed
                && let Some(tx) = inner.command_tx.as_ref()
            {
                let _ = tx.send(json!({
                    "type": "cancel",
                    "requestId": self.request_id,
                }));
            }
        }
    }
}

impl ChatBridge {
    pub fn attach_cdp(&self) -> (mpsc::UnboundedReceiver<Value>, ChatSessionGuard) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.session_id = inner.session_id.wrapping_add(1);
        let session_id = inner.session_id;
        inner.command_tx = Some(tx);
        // Any turn started on the previous socket can never deliver further events.
        if let Some(active) = inner.active.take()
            && !active.finished
        {
            let _ = active.events.send(ChatEvent::Error {
                status: 503,
                code: "chat_bridge_disconnected".to_string(),
                message: "ChatGPT 桌面页面已重新连接，请重试".to_string(),
            });
        }
        (
            rx,
            ChatSessionGuard {
                bridge: self.clone(),
                session_id,
            },
        )
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_connected(&self) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.command_tx.as_ref().is_some_and(|tx| !tx.is_closed())
    }

    pub fn start_request(
        &self,
        prompt: String,
        preferred_model: &str,
        temporary: bool,
    ) -> Result<ChatTurnHandle, ChatBridgeError> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(command_tx) = inner.command_tx.as_ref().filter(|tx| !tx.is_closed()) else {
            return Err(ChatBridgeError {
                status: 503,
                code: "chat_bridge_disconnected",
                message: "ChatGPT 桌面应用未连接，请先打开 ChatGPT 桌面端再重试".to_string(),
            });
        };
        if inner.active.is_some() {
            return Err(ChatBridgeError {
                status: 503,
                code: "chat_busy",
                message: "桌面端 Chat 正在处理另一条请求，请稍后重试".to_string(),
            });
        }
        let request_id = Uuid::new_v4().to_string();
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let command = json!({
            "type": "start",
            "requestId": request_id,
            "prompt": prompt,
            "preferredModel": preferred_model,
            "temporary": temporary,
        });
        if command_tx.send(command).is_err() {
            inner.command_tx = None;
            return Err(ChatBridgeError {
                status: 503,
                code: "chat_bridge_disconnected",
                message: "ChatGPT 桌面应用连接已断开，请重试".to_string(),
            });
        }
        inner.active = Some(ActiveTurn {
            request_id: request_id.clone(),
            events: event_tx,
            finished: false,
        });
        Ok(ChatTurnHandle {
            bridge: self.clone(),
            request_id,
            rx: event_rx,
            completed: false,
        })
    }

    pub fn handle_event(&self, payload: Value) -> Value {
        let Some(request_id) = payload.get("requestId").and_then(Value::as_str) else {
            return json!({"status": "ignored"});
        };
        let kind = payload
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let matches = inner
            .active
            .as_ref()
            .is_some_and(|a| a.request_id == request_id);
        if !matches {
            return json!({"status": "ignored"});
        }
        match kind {
            "started" => json!({"status": "ok"}),
            "delta" => {
                if let Some(text) = payload.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                    && let Some(active) = inner.active.as_ref()
                {
                    let _ = active.events.send(ChatEvent::Delta(text.to_string()));
                }
                json!({"status": "ok"})
            }
            "done" => {
                if let Some(mut active) = inner.active.take() {
                    active.finished = true;
                    let _ = active.events.send(ChatEvent::Done);
                }
                json!({"status": "ok"})
            }
            "error" => {
                let status = payload
                    .get("status")
                    .and_then(Value::as_u64)
                    .and_then(|v| u16::try_from(v).ok())
                    .filter(|v| (400..=599).contains(v))
                    .unwrap_or(502);
                let code = payload
                    .get("code")
                    .and_then(Value::as_str)
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 64
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    })
                    .unwrap_or("chat_failed")
                    .to_string();
                let message = payload
                    .get("message")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().chars().take(500).collect::<String>())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "桌面端 Chat 请求失败".to_string());
                if let Some(mut active) = inner.active.take() {
                    active.finished = true;
                    let _ = active.events.send(ChatEvent::Error {
                        status,
                        code,
                        message,
                    });
                }
                json!({"status": "ok"})
            }
            _ => json!({"status": "ignored"}),
        }
    }
}

/// Converts stateless Shale instructions and message history into a single
/// prompt string suitable for submitting into the ChatGPT desktop composer.
pub fn format_prompt(instructions: &str, messages: &[(String, String)]) -> String {
    let mut parts = Vec::new();
    let instr = instructions.trim();
    if !instr.is_empty() {
        parts.push(format!("[系统指令]\n{instr}"));
    }
    if messages.len() == 1 {
        parts.push(messages[0].1.clone());
    } else if messages.len() > 1 {
        let history = &messages[..messages.len() - 1];
        let mut hist_lines = Vec::with_capacity(history.len());
        for (role, content) in history {
            let label = if role == "assistant" {
                "助手"
            } else {
                "用户"
            };
            hist_lines.push(format!("{label}：\n{content}"));
        }
        parts.push(format!("[历史对话]\n{}", hist_lines.join("\n\n")));
        parts.push(format!("[当前问题]\n{}", messages.last().unwrap().1));
    }
    parts.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn chat_bridge_streams_deltas_and_prevents_concurrent_turns() {
        let bridge = ChatBridge::default();
        assert!(!bridge.is_connected());
        assert_eq!(
            bridge
                .start_request("hi".into(), CHAT_PREFERRED_SLUG, true)
                .err()
                .unwrap()
                .code,
            "chat_bridge_disconnected"
        );

        let (mut cmd_rx, guard) = bridge.attach_cdp();
        assert!(bridge.is_connected());
        let mut handle = bridge
            .start_request("hello".into(), CHAT_PREFERRED_SLUG, true)
            .unwrap();
        let cmd = cmd_rx.recv().await.unwrap();
        assert_eq!(cmd["type"], "start");
        assert_eq!(cmd["prompt"], "hello");
        assert_eq!(cmd["preferredModel"], "gpt-6-2-instant");
        assert_eq!(cmd["temporary"], true);
        let request_id = cmd["requestId"].as_str().unwrap().to_string();

        assert_eq!(
            bridge
                .start_request("second".into(), CHAT_PREFERRED_SLUG, true)
                .err()
                .unwrap()
                .code,
            "chat_busy"
        );

        bridge.handle_event(json!({"requestId": "wrong", "kind": "delta", "text": "nope"}));
        bridge.handle_event(json!({"requestId": request_id, "kind": "delta", "text": "OK"}));
        bridge.handle_event(json!({"requestId": request_id, "kind": "delta", "text": "!"}));
        bridge.handle_event(json!({"requestId": request_id, "kind": "done"}));

        assert_eq!(handle.recv().await, Some(ChatEvent::Delta("OK".into())));
        assert_eq!(handle.recv().await, Some(ChatEvent::Delta("!".into())));
        assert_eq!(handle.recv().await, Some(ChatEvent::Done));

        // After completion a new request is allowed; dropping it cancels via CDP.
        let handle2 = bridge
            .start_request("cancel me".into(), CHAT_PREFERRED_SLUG, true)
            .unwrap();
        let start2 = cmd_rx.recv().await.unwrap();
        let id2 = start2["requestId"].as_str().unwrap().to_string();
        drop(handle2);
        let cancel = cmd_rx.recv().await.unwrap();
        assert_eq!(cancel["type"], "cancel");
        assert_eq!(cancel["requestId"], id2);

        // Dropping the CDP session guard fails any in-flight turn.
        let mut handle3 = bridge
            .start_request("drop cdp".into(), CHAT_PREFERRED_SLUG, true)
            .unwrap();
        let _ = cmd_rx.recv().await.unwrap();
        drop(guard);
        assert!(!bridge.is_connected());
        assert!(matches!(
            handle3.recv().await,
            Some(ChatEvent::Error { status: 503, code, .. }) if code == "chat_bridge_disconnected"
        ));
    }

    #[test]
    fn format_prompt_handles_single_and_multi_turn() {
        let single = format_prompt("be concise", &[("user".into(), "2+2?".into())]);
        assert_eq!(single, "[系统指令]\nbe concise\n\n2+2?");

        let multi = format_prompt(
            "study",
            &[
                ("user".into(), "q1".into()),
                ("assistant".into(), "a1".into()),
                ("user".into(), "q2".into()),
            ],
        );
        assert!(multi.contains("[系统指令]\nstudy"));
        assert!(multi.contains("[历史对话]\n用户：\nq1\n\n助手：\na1"));
        assert!(multi.contains("[当前问题]\nq2"));
    }
}
