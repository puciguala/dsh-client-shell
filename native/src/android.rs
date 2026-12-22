use std::{
    collections::HashMap,
    ptr,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, LazyLock, Mutex,
    },
};

use jni::{
    objects::{JObject, JString},
    sys::{jlong, jstring},
    JNIEnv,
};
use tokio::runtime::Runtime;

use crate::protocol::{Output, Service};

struct Android {
    runtime: Runtime,
    service: Service,
    output: Mutex<Output>,
}

static NEXT: AtomicI64 = AtomicI64::new(1);
static SERVICES: LazyLock<Mutex<HashMap<jlong, Arc<Android>>>> = LazyLock::new(Default::default);

fn service(id: jlong) -> Option<Arc<Android>> {
    SERVICES.lock().unwrap().get(&id).cloned()
}

#[no_mangle]
extern "system" fn Java_local_dsh_client_NativeCore_start(
    mut env: JNIEnv,
    _: JObject,
    store: JString,
) -> jlong {
    let result: Result<_, String> = (|| {
        let path: String = env
            .get_string(&store)
            .map_err(|_| "无效的连接管理数据路径".to_string())?
            .into();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        let (service, output) = Service::open(path.into())?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        SERVICES.lock().unwrap().insert(
            id,
            Arc::new(Android {
                runtime,
                service,
                output: Mutex::new(output),
            }),
        );
        Ok(id)
    })();
    match result {
        Ok(id) => id,
        Err(error) => {
            let _ = env.throw_new("java/lang/IllegalStateException", error);
            0
        }
    }
}

#[no_mangle]
extern "system" fn Java_local_dsh_client_NativeCore_send(
    mut env: JNIEnv,
    _: JObject,
    id: jlong,
    line: JString,
) {
    let result = service(id)
        .ok_or_else(|| "核心服务已关闭".to_string())
        .and_then(|app| {
            let line: String = env
                .get_string(&line)
                .map_err(|_| "无效的核心消息".to_string())?
                .into();
            app.service.accept(app.runtime.handle(), &line)
        });
    if let Err(error) = result {
        let _ = env.throw_new("java/lang/IllegalStateException", error);
    }
}

#[no_mangle]
extern "system" fn Java_local_dsh_client_NativeCore_receive(
    env: JNIEnv,
    _: JObject,
    id: jlong,
) -> jstring {
    let Some(app) = service(id) else {
        return ptr::null_mut();
    };
    let line = app.output.lock().unwrap().recv().ok().flatten();
    line.and_then(|line| env.new_string(line).ok())
        .map_or_else(ptr::null_mut, JString::into_raw)
}

#[no_mangle]
extern "system" fn Java_local_dsh_client_NativeCore_stop(_: JNIEnv, _: JObject, id: jlong) {
    let app = SERVICES.lock().unwrap().remove(&id);
    if let Some(app) = app {
        app.service.close();
    }
}
