// Windows 发布版不弹控制台窗口；dev 版保留 stdout 便于看 git 失败原因。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    zgit_lib::run()
}
