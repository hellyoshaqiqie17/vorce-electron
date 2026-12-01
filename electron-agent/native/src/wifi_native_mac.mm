#import <Foundation/Foundation.h>
#import <CoreWLAN/CoreWLAN.h>
#include <dlfcn.h>
#include <napi.h>

typedef void (*SACLockScreenImmediateFn)(void);

Napi::Value GetSSID(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    @autoreleasepool {
        CWWiFiClient *client = [CWWiFiClient sharedWiFiClient];
        if (client == nil) {
            return env.Null();
        }
        
        CWInterface *interface = [client interface];
        if (interface == nil) {
            return env.Null();
        }
        
        NSString *ssid = [interface ssid];
        if (ssid == nil) {
            return Napi::String::New(env, "");
        }
        
        return Napi::String::New(env, [ssid UTF8String]);
    }
}

Napi::Value LockScreen(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    static void* loginHandle = nullptr;
    if (!loginHandle) {
        loginHandle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY);
        if (!loginHandle) {
            loginHandle = dlopen("/System/Library/PrivateFrameworks/login.framework/login", RTLD_LAZY);
        }
    }
    if (!loginHandle) {
        return Napi::Boolean::New(env, false);
    }

    SACLockScreenImmediateFn lockFn =
        reinterpret_cast<SACLockScreenImmediateFn>(dlsym(loginHandle, "SACLockScreenImmediate"));
    if (!lockFn) {
        return Napi::Boolean::New(env, false);
    }

    lockFn();
    return Napi::Boolean::New(env, true);
}
