#include <napi.h>

// Forward declarations implemented in platform-specific files
Napi::Value GetSSID(const Napi::CallbackInfo& info);
Napi::Value LockScreen(const Napi::CallbackInfo& info);

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set(Napi::String::New(env, "getSSID"), Napi::Function::New(env, GetSSID));
    exports.Set(Napi::String::New(env, "lockScreen"), Napi::Function::New(env, LockScreen));
    return exports;
}

NODE_API_MODULE(wifi_native, Init)
