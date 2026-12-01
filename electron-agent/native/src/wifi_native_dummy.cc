#include <napi.h>

Napi::Value GetSSID(const Napi::CallbackInfo& info) {
    return info.Env().Null();
}

Napi::Value LockScreen(const Napi::CallbackInfo& info) {
    return Napi::Boolean::New(info.Env(), false);
}
