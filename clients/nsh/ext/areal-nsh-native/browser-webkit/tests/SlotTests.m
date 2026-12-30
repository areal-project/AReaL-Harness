// Run as a standalone AppKit executable, never in a Rust test worker thread.
// clang -fobjc-arc -fblocks -framework AppKit -framework WebKit tests/SlotTests.m -o "$out"
#import "../src/Slot.m"
#import <assert.h>

static void waitFor(BOOL (^condition)(void)) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:15];
    while (!condition() && deadline.timeIntervalSinceNow > 0)
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    if (!condition()) fprintf(stderr,"timeout gen=%llu connected=%d ready=%llu deny=%p compileFailed=%d\n",requiredPolicyGen,connected,slots.allValues.firstObject.policyReadyGen,suspension,compileFailed);
    assert(condition());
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
            areal_browser_port(41671);
            waitFor(^BOOL { return slot.ready || compileFailed; });
            assert(!compileFailed && slot.ready);
            for (NSString *host in @[@"localhost",@"127.0.0.20",@"[::1]",@"[::ffff:127.0.0.1]"]) {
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
            if (argc == 3) {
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
            }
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
