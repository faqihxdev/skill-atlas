fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "desktop_state",
                "set_keep_in_tray",
                "set_start_at_login",
                "switch_to_tray_owner",
                "start_local_server",
                "agent_connections",
                "connect_agent",
                "disconnect_agent",
                "set_cli_in_path",
                "check_for_update",
                "install_update",
            ]),
        ),
    )
    .expect("failed to build Tauri app manifest");
}
