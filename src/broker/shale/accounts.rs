//! Authenticated local account & subscription pool management endpoints for Shale.
//! Reuses BridgeService validation and never exposes Codex-restarting switch/web-login actions.
use super::*;
use crate::BridgeService;

#[derive(Clone)]
struct Accounts {
    service: BridgeService,
    secret: String,
}

pub(super) fn routes(service: BridgeService, secret: String) -> Router<BrokerState> {
    Router::new()
        .route("/shale/v1/accounts", post(request))
        .layer(axum::extract::DefaultBodyLimit::max(512 * 1024))
        .with_state(Accounts { service, secret })
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    List,
    Activity,
    Usage {
        record_id: String,
    },
    AstraCheck {
        record_id: String,
        #[serde(default)]
        batch: bool,
    },
    Rename {
        record_id: String,
        #[serde(default)]
        alias: Option<String>,
    },
    Delete {
        record_id: String,
    },
    Import {
        auth_contents: String,
    },
    ResetCredits {
        record_id: String,
    },
    ConsumeResetCredit {
        record_id: String,
        #[serde(default)]
        credit_id: Option<String>,
        redeem_request_id: String,
    },
    SetResetCreditRule {
        record_id: String,
        credit_id: String,
        #[serde(default)]
        expires_at: Option<Value>,
        #[serde(default)]
        on_short_exhausted: bool,
        #[serde(default)]
        on_long_exhausted: bool,
    },
    SaveSubscription {
        config: Value,
    },
    DiscoverSubscription {
        config: Value,
    },
}

async fn request(State(s): State<Accounts>, req: Request) -> Response<Body> {
    if !http::bearer_matches(req.headers(), &s.secret) {
        return reject(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Ok(Json(action)) = Json::<Action>::from_request(req, &s).await else {
        return reject(StatusCode::BAD_REQUEST, "invalid_account_action");
    };
    let (path, payload) = match action {
        Action::List => ("/accounts/list", json!({})),
        Action::Activity => ("/accounts/activity", json!({})),
        Action::Usage { record_id } => ("/accounts/usage", json!({"recordId": record_id})),
        Action::AstraCheck { record_id, batch } => (
            "/accounts/astra-check",
            json!({"recordId": record_id, "batch": batch}),
        ),
        Action::Rename { record_id, alias } => (
            "/accounts/rename",
            json!({"recordId": record_id, "alias": alias}),
        ),
        Action::Delete { record_id } => ("/accounts/delete", json!({"recordId": record_id})),
        Action::Import { auth_contents } => {
            ("/accounts/import", json!({"authContents": auth_contents}))
        }
        Action::ResetCredits { record_id } => {
            ("/accounts/reset-credits", json!({"recordId": record_id}))
        }
        Action::ConsumeResetCredit {
            record_id,
            credit_id,
            redeem_request_id,
        } => (
            "/accounts/reset-credits/consume",
            json!({
                "recordId": record_id,
                "creditId": credit_id,
                "redeemRequestId": redeem_request_id,
            }),
        ),
        Action::SetResetCreditRule {
            record_id,
            credit_id,
            expires_at,
            on_short_exhausted,
            on_long_exhausted,
        } => (
            "/accounts/reset-credits/rules/set",
            json!({
                "recordId": record_id,
                "creditId": credit_id,
                "expiresAt": expires_at,
                "onShortExhausted": on_short_exhausted,
                "onLongExhausted": on_long_exhausted,
            }),
        ),
        Action::SaveSubscription { config } => ("/api-providers/subscription/save", config),
        Action::DiscoverSubscription { config } => ("/api-providers/subscription/discover", config),
    };
    let reply = s.service.handle(path, payload).await;
    http::json(StatusCode::OK, &reply)
}
