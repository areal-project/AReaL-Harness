#import "../src/Slot.m"
#import <assert.h>

static void waitUntil(BOOL (^condition)(void)) {
    NSTimeInterval deadline = NSProcessInfo.processInfo.systemUptime + 12;
    while (!condition() && NSProcessInfo.processInfo.systemUptime < deadline)
        {
        NSEvent *ev = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate dateWithTimeIntervalSinceNow:0.01] inMode:NSDefaultRunLoopMode dequeue:YES];
        if (ev) [NSApp sendEvent:ev];
        [NSApp updateWindows];
    }
    assert(condition());
}
static ARealBrowserSlot *slot;
static NSDictionary *run(NSString *op, NSDictionary *params) {
    NSMutableDictionary *cmd = [@{@"op":op,@"origin":slot.origin,@"docEpoch":@(slot.docEpoch),
        @"textBytes":@8000,@"loopbackOnly":@YES} mutableCopy];
    [cmd addEntriesFromDictionary:params];
    __block NSDictionary *result;
    [slot performAgent:cmd reply:^(NSDictionary *reply){ result = reply; }];
    waitUntil(^BOOL { return result != nil; });
    fprintf(stderr,"%s %s %s commit=%d\n",op.UTF8String,[result[@"phase"] UTF8String],[result[@"code"] UTF8String],[result[@"navigationCommitted"] boolValue]);
    return result;
}
static id eval(NSString *script) {
    __block BOOL done = NO;
    __block id result;
    [slot.web evaluateJavaScript:script completionHandler:^(id value, NSError *error){ if(error) NSLog(@"%@",error); assert(!error); result=value; done=YES; }];
    waitUntil(^BOOL{return done;});
    return result;
}
static void pickButton(WKWebView *web, NSWindow *window) {
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_SEC/4),dispatch_get_main_queue(),^{
                    NSPoint pos=[web convertPoint:NSMakePoint(40,30) toView:nil];
                    for (NSNumber *type in @[@(NSEventTypeLeftMouseDown),@(NSEventTypeLeftMouseUp)]) {
                        NSEvent *ev=[NSEvent mouseEventWithType:type.integerValue location:pos modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
                        if (type.integerValue == NSEventTypeLeftMouseDown) [web mouseDown:ev]; else [web mouseUp:ev];
                    }
                });
}
static void assertMasked(NSDictionary *reply) {
    assert(reply[@"png"]); NSData *data=[[NSData alloc] initWithBase64EncodedString:reply[@"png"] options:0];
    NSBitmapImageRep *rep=[NSBitmapImageRep imageRepWithData:data];
    assert(rep && rep.pixelsWide>0 && rep.pixelsHigh>0);
    for (NSNumber *y in @[@110,@250]) {
        NSColor *c=[[rep colorAtX:20*rep.pixelsWide/800 y:y.integerValue*rep.pixelsHigh/450] colorUsingColorSpace:NSColorSpace.deviceRGBColorSpace];
        assert(c && c.redComponent==0 && c.greenComponent==0 && c.blueComponent==0 && c.alphaComponent==1);
    }
}
int main(int argc,char **argv){
    @autoreleasepool {
        assert(agentLoopback(@"localhost") && agentLoopback(@"[::1]") && agentLoopback(@"127.0.0.2"));
        assert(!agentLoopback(@"0.0.0.0") && !agentLoopback(@"app.localhost") && !agentLoopback(nil));
        [NSApplication sharedApplication]; [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory]; [NSApp finishLaunching];
        const char *raw="{\"slotToken\":\"areal.browser.slot.agent\",\"viewGen\":1,\"inspectable\":false,\"storePolicy\":\"ephemeral\"}";
        assert(areal_browser_register(raw)==1);
        WKWebView *web=[ARealBrowserSlot mountSlot:@"areal.browser.slot.agent"];
        slot=slots[@"areal.browser.slot.agent"];
        NSWindow *window=[[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,800,520)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        NSView *parent=[[NSView alloc] initWithFrame:NSMakeRect(0,0,800,450)];
        [window.contentView addSubview:parent];
        [parent addSubview:web]; web.frame=parent.bounds;
        NSTextView *chat=[[NSTextView alloc] initWithFrame:NSMakeRect(0,450,800,70)];
        [window.contentView addSubview:chat];
        [window setLevel:NSFloatingWindowLevel]; [window orderFrontRegardless]; [window makeKeyWindow]; [window makeFirstResponder:chat];
        areal_browser_port(41671);
        waitUntil(^BOOL{return slot.ready;});
        NSString *url=[NSString stringWithUTF8String:argv[1]];
        if (argc == 3 && !strcmp(argv[2],"--provider")) {
            puts(argv[1]); fflush(stdout);
            char *line = NULL; size_t capacity = 0;
            while (getline(&line,&capacity,stdin)>0) {
                @autoreleasepool {
                    NSDictionary *cmd = decode(line);
                    __block NSDictionary *out;
                    [slot performAgent:cmd reply:^(NSDictionary *reply){ out = reply; }];
                    waitUntil(^BOOL{return out != nil;});
                    NSMutableDictionary *clean = [out mutableCopy];
                    [clean removeObjectForKey:@"dispatched"];
                    [clean removeObjectForKey:@"citation"];
                    NSData *data = [NSJSONSerialization dataWithJSONObject:clean options:0 error:nil];
                    fwrite(data.bytes,1,data.length,stdout); puts(""); fflush(stdout);
                }
            }
            free(line); [ARealBrowserSlot disposeView:web]; [window orderOut:nil];
            return 0;
        }
        assert([run(@"navigate",@{@"url":url})[@"navigationCommitted"] boolValue]);
        NSDictionary *obs=run(@"observe",@{});
        assert([obs[@"nodes"][0][@"name"] isEqual:@"Dialog"]);
        assert([obs[@"nodes"][0][@"ref"] isEqual:@"r1"]);
        NSDictionary *click=@{@"kind":@"click",@"ref":@"r1",@"obsNonce":obs[@"obsNonce"]};
        NSDictionary *dialog=run(@"act",click);
        assert([dialog[@"dialog"] isEqual:@"alert"]);
        assert(window.firstResponder==chat);
        obs=run(@"observe",@{});
        NSDictionary *fill=@{@"kind":@"fill",@"ref":@"r2",@"obsNonce":obs[@"obsNonce"],@"value":@"filled"};
        assert([run(@"act",fill)[@"phase"] isEqual:@"completed"]);
        eval(@"if (document.querySelector('#safe').value !== 'filled') throw Error()");
        assert(window.firstResponder==chat);
        [chat setMarkedText:@"漢" selectedRange:NSMakeRange(1,0) replacementRange:NSMakeRange(NSNotFound,0)];
        assert(chat.hasMarkedText);
        assert([run(@"act",click)[@"code"] isEqual:@"USER_COMPOSING"]);
        assert(window.firstResponder==chat && chat.hasMarkedText);
        [chat unmarkText];
        parent.hidden=YES;
        assert([run(@"capture",@{})[@"phase"] isEqual:@"refused_not_sent"]);
        parent.hidden=NO; [web setNeedsDisplay:YES]; [window display];
        NSDate *d=[NSDate dateWithTimeIntervalSinceNow:0.3]; waitUntil(^BOOL{return d.timeIntervalSinceNow<0;}); eval(@"if(document.hidden)throw Error()"); NSDictionary *png=run(@"capture",@{});
        assertMasked(png);
        eval(@"window.interrupted=false; window.blocker=new MutationObserver(()=>{if(otp.style.filter==='brightness(0)'){blocker.disconnect();interrupted=true;location.href='https://outside.invalid/'}});blocker.observe(otp,{attributes:true})");
        NSDictionary *interrupted=run(@"capture",@{});
        assert([eval(@"interrupted") boolValue]);
        assert([interrupted[@"phase"] isEqual:@"refused_not_sent"] && !interrupted[@"png"]);
        eval(@"if(document.querySelector('[style*=brightness]'))throw Error('capture blackout leaked')");
        assertMasked(run(@"capture",@{}));

        eval(@"window.trustedClicks=0;document.querySelector('button').onclick=e=>{if(e.isTrusted)trustedClicks++};void 0");
        __block NSDictionary *cancelled;
        [slot performAgent:@{@"op":@"pick",@"origin":slot.origin,@"docEpoch":@(slot.docEpoch)}
            reply:^(NSDictionary *reply){cancelled=reply;}];
        // Cross the WebContent queue so the trusted-click listener has been installed.
        eval(@"void 0");
        assert(slot.agentReply && !cancelled);
        [slot abortAgent];
        assert([cancelled[@"phase"] isEqual:@"refused_not_sent"] && !cancelled[@"png"]);
        pickButton(web,window);
        waitUntil(^BOOL{return [eval(@"trustedClicks===1") boolValue];});
        eval(@"if(document.querySelector('[style*=brightness]'))throw Error('pick blackout leaked')");
        assertMasked(run(@"capture",@{}));
        pickButton(web,window);
        NSDictionary *picked=run(@"pick",@{});
        assertMasked(picked);
        assert(picked[@"citation"] && picked[@"citation"]!=NSNull.null);
        obs=run(@"observe",@{});
        eval(@"history.pushState(null,'','/spa');");
        assert([run(@"act",(@{@"kind":@"click",@"ref":@"r1",@"obsNonce":obs[@"obsNonce"]}))[@"code"] isEqual:@"STALE_SNAPSHOT"]);
        obs=run(@"observe",@{});
        NSUInteger beforeReplace=slot.docEpoch;
        eval(@"history.replaceState({step:2},'', location.href);");
        assert([run(@"act",(@{@"kind":@"click",@"ref":@"r1",@"obsNonce":obs[@"obsNonce"]}))[@"code"] isEqual:@"STALE_SNAPSHOT"]);
        assert(slot.docEpoch > beforeReplace);
        for (NSString *op in @[@"capture",@"pick"]) {
            eval(@"window.moved=false; window.watch=new MutationObserver(()=>{if(!otp.style.filter||moved)return;moved=true;otp.style.left='230px';frame.style.left='260px';otp.style.left='0px';frame.style.left='0px';});watch.observe(otp,{attributes:true})");
            if ([op isEqual:@"pick"]) {
                pickButton(web,window);
            }
            NSDictionary *bad=run(op,@{});
            assert(!bad[@"png"] && [bad[@"code"] isEqual:@"CAPTURE_PRIVACY_UNVERIFIED"]);
            eval(@"watch.disconnect();if(!moved)throw Error()");
        }
        obs=run(@"observe",@{});
        assert([obs[@"nodes"][5][@"name"] isEqual:@"Section"]);
        NSTimeInterval started = NSProcessInfo.processInfo.systemUptime;
        NSDictionary *jump=run(@"act",@{@"kind":@"click",@"ref":@"r6",@"obsNonce":obs[@"obsNonce"]});
        assert([jump[@"phase"] isEqual:@"completed"] && ![jump[@"navigationCommitted"] boolValue]);
        assert(NSProcessInfo.processInfo.systemUptime - started < 2);
        eval(@"if(location.hash !== '#section2')throw Error()");
        obs=run(@"observe",@{});
        NSDictionary *blocked=run(@"act",@{@"kind":@"click",@"ref":@"r5",@"obsNonce":obs[@"obsNonce"]});
        assert([blocked[@"code"] isEqual:@"CROSS_ORIGIN_TRANSITION_BLOCKED"]);
        assert(![blocked[@"navigationCommitted"] boolValue]);
        blocked=run(@"navigate",@{@"url":[url stringByAppendingString:@"redirect"]});
        assert([blocked[@"code"] isEqual:@"CROSS_ORIGIN_TRANSITION_BLOCKED"]);
        assert(![blocked[@"navigationCommitted"] boolValue]);
        waitUntil(^BOOL{return !web.loading;});
        for (int i=0;i<2;i++) {
            obs=run(@"observe",@{});
            NSDictionary *reply=run(@"act",@{@"kind":@"click",@"ref":i?@"r4":@"r3",@"obsNonce":obs[@"obsNonce"]});
            if (i) assert([reply[@"phase"] isEqual:@"failed_after_dispatch"] && ![reply[@"navigationCommitted"] boolValue]);
            else {
                assert([reply[@"navigationCommitted"] boolValue]);
                assert([run(@"observe",@{})[@"nodes"][0][@"name"] isEqual:@"Dialog"]);
            }
        }
        [ARealBrowserSlot disposeView:web]; [window orderOut:nil];
        puts("PASS native agent, dialog, protected refs, focus, composition, hidden ancestor, SPA, blackout and navigation");
    }
}
