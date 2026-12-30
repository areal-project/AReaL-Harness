// Run as a standalone AppKit executable, never in a Rust test worker thread.
// clang -fobjc-arc -fblocks -framework AppKit -framework WebKit tests/SlotTests.m -o "$out"
#import <Foundation/Foundation.h>
// The standalone test must never open or clear the real shared Browser profile.
static NSUUID *testStoreID;
#define AREAL_SLOT_TEST_STORE testStoreID
#import "../src/Slot.m"
#import <assert.h>

static void waitFor(BOOL (^condition)(void)) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:15];
    while (!condition() && deadline.timeIntervalSinceNow > 0)
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    if (!condition()) fprintf(stderr,"timeout gen=%llu connected=%d ready=%llu deny=%p compileFailed=%d\n",requiredPolicyGen,connected,slots.allValues.firstObject.policyReadyGen,suspension,compileFailed);
    assert(condition());
}

API_AVAILABLE(macos(14.0))
static NSDictionary *snapshot(ARealBrowserSlot *slot) {
    __block NSDictionary *state;
    [slot execute:@{@"op":@"state"} reply:^(NSDictionary *reply) { state = reply; }];
    assert(state);
    return state;
}

API_AVAILABLE(macos(14.0))
static void testTermination(ARealBrowserSlot *slot, BOOL reload) {
    WKWebView *view = slot.web;
    __block int cancellations = 0;
    void (^cancel)(BOOL, NSString *) = ^(BOOL ok, NSString *value) {
        assert(!ok && !value);
        cancellations++;
    };
    for (int popup = 0; popup <= 1; popup++) {
        if (popup) {
            // Recreate an open child without bringing a test window to the foreground.
            slot.child = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:view.configuration];
            slot.panel = [NSPanel new];
            slot.panel.contentView = slot.child;
            popupOwner = slot;
        }
        [slot show:@"confirm" text:@"pending" initial:nil done:cancel];
        NSDictionary *before = snapshot(slot);
        assert(before[@"dialog"] && [before[@"pinned"] boolValue]);
        void (^late)(BOOL, NSString *) = slot.dialog;
        [slot webViewWebContentProcessDidTerminate:view];
        NSDictionary *after = snapshot(slot);
        assert([after[@"error"] isEqual:@"ERR_NSH_WEBVIEW_TERMINATED"]);
        assert(!after[@"dialog"] && ![after[@"pinned"] boolValue] && !slot.dialog);
        assert(!slot.child && !slot.panel && !popupOwner);
        late(YES, nil);
        assert(cancellations == popup + 1);
    }

    [slot show:@"alert" text:@"old document" initial:nil done:cancel];
    if (reload) {
        [slot execute:@{@"op":@"reload"} reply:^(NSDictionary *reply) { assert(!reply[@"error"]); }];
        waitFor(^BOOL { return !slot.state[@"error"] && !view.loading && [view.title isEqual:@"settled"]; });
    } else {
        [slot webView:view didCommitNavigation:nil];
    }
    assert(cancellations == 3 && !slot.dialog && !snapshot(slot)[@"dialog"]);
    __block BOOL accepted = NO;
    [slot show:@"confirm" text:@"new document" initial:nil done:^(BOOL ok, NSString *value) { accepted = ok; }];
    assert([snapshot(slot)[@"dialog"][@"message"] isEqual:@"new document"]);
    [slot execute:@{@"op":@"dialog", @"accept":@YES} reply:^(NSDictionary *reply) { assert(!reply[@"error"]); }];
    assert(accepted && ![snapshot(slot)[@"pinned"] boolValue]);
}

API_AVAILABLE(macos(14.0))
static NSArray<NSHTTPCookie *> *cookies(WKWebView *view) {
    __block NSArray *result;
    [view.configuration.websiteDataStore.httpCookieStore getAllCookies:^(NSArray *items) { result = items; }];
    waitFor(^BOOL { return result != nil; });
    return result;
}

API_AVAILABLE(macos(14.0))
static void seedFixture(WKWebView *view, NSString *header) {
    NSHTTPCookie *fixture = [NSHTTPCookie cookiesWithResponseHeaderFields:@{@"Set-Cookie":header}
        forURL:[NSURL URLWithString:@"https://profile.invalid/test"]].firstObject;
    assert(fixture);
    __block BOOL done = NO;
    [view.configuration.websiteDataStore.httpCookieStore setCookie:fixture completionHandler:^{ done = YES; }];
    waitFor(^BOOL { return done; });
}

API_AVAILABLE(macos(14.0))
static NSDictionary *clearAll(ARealBrowserSlot *slot) {
    __block NSDictionary *result;
    [slot execute:@{@"op":@"clearSiteData", @"scope":@"all"} reply:^(NSDictionary *reply) { result = reply; }];
    waitFor(^BOOL { return result != nil; });
    return result;
}

API_AVAILABLE(macos(14.0))
static void testSharedProfile(ARealBrowserSlot *privateSlot) {
    testStoreID = NSUUID.UUID;
    BOOL protected;
    __weak WKWebsiteDataStore *profile;
    @autoreleasepool {
        NSMutableArray<WKWebView *> *views = [NSMutableArray array];
        for (NSString *token in @[@"areal.browser.slot.first", @"areal.browser.slot.second"]) {
            NSDictionary *cfg = @{@"slotToken":token, @"viewGen":@1, @"inspectable":@NO,
                                  @"storePolicy":@"persistent_shared"};
            NSData *json = [NSJSONSerialization dataWithJSONObject:cfg options:0 error:nil];
            NSString *raw = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
            assert(areal_browser_register(raw.UTF8String) == 1);
            WKWebView *view = [ARealBrowserSlot mountSlot:token];
            assert([view.configuration.websiteDataStore.identifier isEqual:testStoreID]);
            [views addObject:view];
        }
        profile = views.firstObject.configuration.websiteDataStore;
        assert(cookies(views.firstObject).count == 0);
        seedFixture(views.firstObject, @"strict=synthetic; Path=/test; Secure; HttpOnly; SameSite=Strict");
        seedFixture(views.firstObject, @"lax=synthetic; Domain=profile.invalid; Path=/; SameSite=Lax; Max-Age=3600");
        seedFixture(views.firstObject, @"none=synthetic; Path=/; Secure; SameSite=None");
        NSArray<NSHTTPCookie *> *shared = cookies(views.lastObject);
        assert(shared.count == 3 && cookies(privateSlot.web).count == 0);
        for (NSHTTPCookie *item in shared) {
            if ([item.name isEqual:@"strict"]) {
                assert([item.domain isEqual:@"profile.invalid"] && [item.path isEqual:@"/test"]);
                assert(item.secure && item.HTTPOnly && item.sessionOnly && !item.expiresDate);
                assert([item.sameSitePolicy isEqual:NSHTTPCookieSameSiteStrict]);
            } else if ([item.name isEqual:@"lax"]) {
                assert([item.domain isEqual:@".profile.invalid"] && [item.path isEqual:@"/"]);
                assert(!item.secure && !item.HTTPOnly && !item.sessionOnly);
                assert(fabs(item.expiresDate.timeIntervalSinceNow - 3600) < 30);
                assert([item.sameSitePolicy isEqual:NSHTTPCookieSameSiteLax]);
            } else {
                assert([item.name isEqual:@"none"] && item.secure && !item.sameSitePolicy);
            }
        }
        NSDictionary *reply = clearAll(privateSlot);
        protected = [reply[@"error"] isEqual:@"UNSUPPORTED_OPERATION"] &&
            cookies(views.firstObject).count == 3;
        assert(!clearAll(slots[@"areal.browser.slot.first"])[@"error"]);
        assert(cookies(views.lastObject).count == 0);
        for (WKWebView *view in views) [ARealBrowserSlot disposeView:view];
    }
    waitFor(^BOOL { return !profile; });
    __block BOOL removed = NO;
    [WKWebsiteDataStore removeDataStoreForIdentifier:testStoreID completionHandler:^(NSError *error) {
        assert(!error);
        removed = YES;
    }];
    waitFor(^BOOL { return removed; });
    assert(protected);
    puts("PASS shared Browser profile readback, incognito isolation and clear authorization");
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (@available(macOS 14, *)) {
            [NSApplication sharedApplication];
            NSString *token = @"areal.browser.slot.test";
            const char *raw = "{\"slotToken\":\"areal.browser.slot.test\",\"viewGen\":1,"
                "\"inspectable\":false,\"storePolicy\":\"ephemeral\"}";
            assert(![ARealBrowserSlot mountSlot:token]);
            assert(areal_browser_register(raw) == 1);
            assert(areal_browser_register(raw) == 0);
            assert(![ARealBrowserSlot mountSlot:token]);
            areal_browser_release(token.UTF8String, 1);
            assert(areal_browser_register(raw) == 1);
            WKWebView *view = [ARealBrowserSlot mountSlot:token];
            assert(view && !view.inspectable && !view.configuration.websiteDataStore.persistent);
            assert(![ARealBrowserSlot mountSlot:token]);
            ARealBrowserSlot *slot = slots[token];
            assert(!slot.ready);
            areal_browser_port(80);
            areal_browser_port(443);
            areal_browser_port(41671);
            waitFor(^BOOL { return slot.ready || compileFailed; });
            assert(!compileFailed && slot.ready);
            for (NSString *url in @[@"http://user@localhost/", @"wss://user@[::ffff:0:0]/"]) {
                BOOL matched = NO;
                for (NSDictionary *entry in rules()) {
                    NSString *pattern = entry[@"trigger"][@"url-filter"];
                    if ([url rangeOfString:pattern options:NSRegularExpressionSearch].location == 0) {
                        matched = YES;
                        break;
                    }
                }
                assert(matched);
            }
            for (NSString *host in @[@"localhost",@"127.0.0.20",@"[::1]",@"[::ffff:127.0.0.1]",
                                     @"[::ffff:0.0.0.0]",@"[::ffff:0:0]",@"a_b.localhost",@"a~b.localhost"]) {
                assert(!safeURL([NSURL URLWithString:[NSString stringWithFormat:@"http://%@:41671/",host]]));
                assert(safeURL([NSURL URLWithString:[NSString stringWithFormat:@"http://%@:5173/",host]]));
            }
            assert(!safeURL([NSURL URLWithString:@"https://u:p@example.org"]));
            assert(!safeURL([NSURL URLWithString:@"file:///"]));
            uint64_t prior = requiredPolicyGen;
            areal_browser_port(41672);
            waitFor(^BOOL { return requiredPolicyGen > prior && slot.ready; });
            assert(!safeURL([NSURL URLWithString:@"https://localhost:41671"]));
            assert(!safeURL([NSURL URLWithString:@"http://127.0.0.1:41672"]));
            if (argc >= 3) {
                uint64_t generation = requiredPolicyGen;
                areal_browser_port(atoi(argv[1]));
                NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%s/", argv[2]];
                dispatch_async(dispatch_get_main_queue(), ^{
                    assert(requiredPolicyGen > generation && !slot.ready);
                    [slot execute:@{@"op":@"navigate", @"url":url} reply:^(NSDictionary *reply) {
                        assert(!reply[@"error"]);
                    }];
                    assert(slot.deferredLoad && !view.URL);
                });
                waitFor(^BOOL { return [view.title isEqual:@"settled"]; });
                assert(slot.ready && !slot.deferredLoad);
                __block BOOL evaluated = NO;
                [slot execute:@{@"op":@"evaluate", @"script":@"document.title"} reply:^(NSDictionary *reply) {
                    evaluated = [reply[@"value"] isEqual:@"settled"];
                }];
                waitFor(^BOOL { return evaluated; });
                for (int i = 3; i < argc; i++) {
                    NSString *blocked = [NSString stringWithFormat:@"http://%s:%s/navigation", argv[i], argv[1]];
                    assert(safeURL([NSURL URLWithString:[NSString stringWithFormat:@"http://%s:%s/", argv[i], argv[2]]]));
                    __block BOOL rejected = NO;
                    [slot execute:@{@"op":@"navigate", @"url":blocked} reply:^(NSDictionary *reply) {
                        rejected = [reply[@"error"] isEqual:@"Navigation blocked"];
                    }];
                    assert(rejected && [view.URL.absoluteString isEqual:url]);
                }
            }
            testSharedProfile(slot);
            testTermination(slot, argc >= 3);
            puts("PASS termination cancels dialogs, releases popup ownership and permits dialogs after commit");
            __block int calls = 0;
            [slot show:@"alert" text:@"hello" initial:nil done:^(BOOL ok, NSString *value) { calls++; }];
            void (^late)(BOOL, NSString *) = slot.dialog;
            areal_browser_port(0);
            waitFor(^BOOL { return !slot.ready; });
            [ARealBrowserSlot disposeView:view];
            late(YES, nil);
            assert(calls == 1 && !slots[token] && !view.navigationDelegate && !view.UIDelegate);
            puts("PASS registration, ephemeral store, policy compilation, loopback, rotation, disconnect, disposal and once");
        } else return 77;
    }
}
