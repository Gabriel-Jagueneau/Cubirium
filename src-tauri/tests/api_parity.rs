use cubirium_lib::api::build_router;
use cubirium_lib::services::config::resolve_public_dir;
use cubirium_lib::services::installers::compute_required_java;
use cubirium_lib::AppState;
use serde_json::Value;
use std::net::SocketAddr;
use tokio::net::TcpListener;

async fn spawn_test_server() -> SocketAddr {
    let public_dir = resolve_public_dir(None);
    let state = AppState::new(public_dir);
    let router = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    addr
}

#[test]
fn test_required_java_versions() {
    assert_eq!(compute_required_java("1.7.10"), 8);
    assert_eq!(compute_required_java("1.16.5"), 8);
    assert_eq!(compute_required_java("1.17.1"), 17);
    assert_eq!(compute_required_java("1.20.4"), 17);
    assert_eq!(compute_required_java("1.20.5"), 21);
    assert_eq!(compute_required_java("1.21.1"), 21);
    assert_eq!(compute_required_java("26.3"), 25);
}

#[tokio::test]
async fn test_api_parity_and_security() {
    let addr = spawn_test_server().await;
    let base = format!("http://{}", addr);
    let client = reqwest::Client::new();

    // 1. Security: DNS rebinding Host rejection
    let bad_host = client
        .get(format!("{}/api/status", base))
        .header("Host", "evil.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_host.status().as_u16(), 403);

    // 2. Security: Bad Origin rejection
    let bad_origin = client
        .get(format!("{}/api/status", base))
        .header("Origin", "https://evil.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status().as_u16(), 403);

    // 2b. Security: POST without session cookie rejected (401)
    let no_cookie_post = client
        .post(format!("{}/api/settings", base))
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(no_cookie_post.status().as_u16(), 401);

    // 2c. Security: GET / issues HttpOnly session cookie + CSP header + injects APP_VERSION
    let root_resp = client.get(format!("{}/", base)).send().await.unwrap();
    assert_eq!(root_resp.status().as_u16(), 200);
    assert!(root_resp.headers().get("content-security-policy").is_some());
    assert!(root_resp
        .headers()
        .get_all("set-cookie")
        .iter()
        .any(|v| v.to_str().unwrap_or("").starts_with("cubirium_session=")));
    let root_html = root_resp.text().await.unwrap();
    let expected_ver = env!("CARGO_PKG_VERSION");
    assert!(root_html.contains(&format!("data-app-version=\"{}\"", expected_ver)));
    assert!(!root_html.contains("__APP_VERSION__"));

    // 2d. Single source of truth: GET /api/app/version
    let ver_resp = client.get(format!("{}/api/app/version", base)).send().await.unwrap();
    assert_eq!(ver_resp.status().as_u16(), 200);
    let ver_json: Value = ver_resp.json().await.unwrap();
    assert_eq!(ver_json["version"], expected_ver);

    // 3. GET /api/status
    let st_resp = client.get(format!("{}/api/status", base)).send().await.unwrap();
    assert_eq!(st_resp.status().as_u16(), 200);
    let st_json: Value = st_resp.json().await.unwrap();
    assert!(st_json.get("minecraft").is_some());
    assert!(st_json.get("tunnel").is_some());
    assert!(st_json.get("welcomeNeeded").is_some());

    // 4. GET /api/settings (never leaks tunnelOwnerToken)
    let set_resp = client.get(format!("{}/api/settings", base)).send().await.unwrap();
    assert_eq!(set_resp.status().as_u16(), 200);
    let set_json: Value = set_resp.json().await.unwrap();
    assert!(set_json.get("tunnelOwnerToken").is_none());
    assert!(set_json.get("downloadPath").is_some());
    assert!(set_json.get("tunnelProvider").is_some());

    // 5. GET /api/worlds
    let w_resp = client.get(format!("{}/api/worlds", base)).send().await.unwrap();
    assert_eq!(w_resp.status().as_u16(), 200);
    let w_json: Value = w_resp.json().await.unwrap();
    assert!(w_json["worlds"].is_array());

    // 6. GET /api/domain/status
    let d_resp = client
        .get(format!("{}/api/domain/status", base))
        .send()
        .await
        .unwrap();
    assert_eq!(d_resp.status().as_u16(), 200);
    let d_json: Value = d_resp.json().await.unwrap();
    assert!(d_json.get("subdomain").is_some());
    assert!(d_json.get("fullDomain").is_some());

    // 7. GET /api/system/benchmark
    let b_resp = client
        .get(format!("{}/api/system/benchmark", base))
        .send()
        .await
        .unwrap();
    assert_eq!(b_resp.status().as_u16(), 200);
    let b_json: Value = b_resp.json().await.unwrap();
    assert_eq!(b_json["success"], true);
    assert!(b_json["cpuCores"].as_u64().unwrap_or(0) >= 1);

    // 8. GET /api/worlds/command-suggestions
    let cs_resp = client
        .get(format!("{}/api/worlds/command-suggestions?q=tp", base))
        .send()
        .await
        .unwrap();
    assert_eq!(cs_resp.status().as_u16(), 200);
    let cs_json: Value = cs_resp.json().await.unwrap();
    assert!(!cs_json["suggestions"].as_array().unwrap().is_empty());

    // 9. Unknown API route -> 404 JSON
    let nf_resp = client
        .get(format!("{}/api/does-not-exist", base))
        .send()
        .await
        .unwrap();
    assert_eq!(nf_resp.status().as_u16(), 404);
    let nf_json: Value = nf_resp.json().await.unwrap();
    assert!(nf_json.get("error").is_some());

    // 10. Static file serving (index.html + native-bridge.js)
    let html_resp = client.get(format!("{}/", base)).send().await.unwrap();
    assert_eq!(html_resp.status().as_u16(), 200);
    assert!(html_resp
        .headers()
        .get("cache-control")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("no-store"));
    let bridge_resp = client
        .get(format!("{}/native-bridge.js", base))
        .send()
        .await
        .unwrap();
    assert_eq!(bridge_resp.status().as_u16(), 200);

    // 11. SSE /api/events emits initial status & tunnel events
    let mut sse_resp = client
        .get(format!("{}/api/events", base))
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status().as_u16(), 200);
    let first_chunk = sse_resp.chunk().await.unwrap().unwrap();
    let chunk_str = String::from_utf8_lossy(&first_chunk);
    assert!(chunk_str.contains("\"type\":\"status\""));
}
