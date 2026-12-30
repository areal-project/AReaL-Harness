// Included in ARealBrowserSlot. All callbacks execute on the AppKit queue.
- (NSString *)origin {
    NSURL *url = _web.URL;
    if (!url.host) return @"about:blank";
    NSURLComponents *c = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
    c.path = @""; c.query = nil; c.fragment = nil; c.user = nil; c.password = nil;
    if (c.port.integerValue == ([c.scheme isEqual:@"https"] ? 443 : 80)) c.port = nil;
    return c.string ?: @"about:blank";
}
- (void)invalidateDocument {
    _docEpoch++;
    [_web evaluateJavaScript:@"globalThis.arealAgent?.({op:'invalidate'});void 0" inFrame:nil
        inContentWorld:WKContentWorld.defaultClientWorld completionHandler:nil];
}
- (BOOL)shown {
    return !_disposed && !_parked && _web.window != nil && !_web.isHiddenOrHasHiddenAncestor;
}
- (void)world:(NSDictionary *)args done:(Reply)done {
    [_web callAsyncJavaScript:@"return await globalThis.arealAgent(cmd)" arguments:@{@"cmd":args}
        inFrame:nil inContentWorld:WKContentWorld.defaultClientWorld
        completionHandler:^(id result,NSError *error) {
            done(!error && [result isKindOfClass:NSDictionary.class] ? result : nil);
        }];
}
- (void)settle:(NSDictionary *)result {
    Reply reply = _agentReply;
    if (!reply) return;
    NSMutableDictionary *out = [result mutableCopy];
    out[@"docEpoch"] = @(_docEpoch);
    out[@"origin"] = self.origin;
    out[@"committedDocEpoch"] = @(_committedDocEpoch);
    out[@"dialog"] = _dialogEffect;
    out[@"diagnostics"] = [_diagnostics copy];
    if (!out[@"phase"]) out[@"phase"] = @"completed";
    _agentReply = nil; _agent = nil; _agentNavigation = nil; _dialogEffect = nil;
    _dialogPolicy = nil; _dispatched = NO; _expectNavigation = NO; _navigationCommitted = NO;
    reply(out);
}
- (void)unlockBlackout:(NSDictionary *)cmd {
    [self world:@{@"op":@"unlock",@"token":cmd[@"token"]} done:^(__unused NSDictionary *ignored){}];
}
- (void)abortAgent {
    if (!_agentReply) return;
    if ([_agent[@"op"] isEqual:@"capture"] || [_agent[@"op"] isEqual:@"pick"]) {
        [self unlockBlackout:_agent];
        [self settle:@{@"phase":@"refused_not_sent",@"code":@"CAPTURE_PRIVACY_UNVERIFIED"}];
    } else {
        [self invalidateDocument];
        [self settle:@{@"phase":@"dispatched_unknown"}];
    }
}
- (void)blockedTransition {
    if ([_agent[@"op"] isEqual:@"capture"] || [_agent[@"op"] isEqual:@"pick"]) {
        [self abortAgent];
    } else if (_agentReply) {
        [self invalidateDocument];
        [self settle:@{@"phase":@"failed_after_dispatch",@"code":@"CROSS_ORIGIN_TRANSITION_BLOCKED",
                       @"navigationCommitted":@NO,@"provisionalFailure":@YES}];
    }
}
- (void)blackout:(NSDictionary *)cmd {
    NSUInteger epoch = _docEpoch;
    Reply refused = ^(__unused NSDictionary *ignored) {
        if (self.agent == cmd) [self settle:@{@"phase":@"refused_not_sent",@"code":@"CAPTURE_PRIVACY_UNVERIFIED"}];
    };
    [self world:cmd done:^(NSDictionary *pre) {
        if (self.agent != cmd) { [self unlockBlackout:cmd]; return; }
        if (!pre || epoch != self.docEpoch || !self.shown) {
            [self world:@{@"op":@"unlock",@"token":cmd[@"token"]} done:refused]; return;
        }
        WKSnapshotConfiguration *cfg = [WKSnapshotConfiguration new];
        cfg.afterScreenUpdates = YES;
        [self.web takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage *image,NSError *error) {
            if (self.agent != cmd) { [self unlockBlackout:cmd]; return; }
            [self world:@{@"op":@"unlock",@"token":cmd[@"token"]} done:^(NSDictionary *post) {
                if (self.agent != cmd) { [self unlockBlackout:cmd]; return; }
                if (error || !post || !image || self.docEpoch != epoch || !self.shown) { refused(nil); return; }
                CGImageRef source = [image CGImageForProposedRect:NULL context:nil hints:nil];
                if (!source) { refused(nil); return; }
                size_t w = CGImageGetWidth(source), h = CGImageGetHeight(source);
                double vw = [pre[@"width"] doubleValue], vh = [pre[@"height"] doubleValue];
                if (!(vw>0 && vh>0 && w>0 && h>0 && w<=4096 && h<=4096)) { refused(nil); return; }
                CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
                CGContextRef ctx = CGBitmapContextCreate(NULL,w,h,8,0,rgb,(CGBitmapInfo)kCGImageAlphaPremultipliedLast);
                CGColorSpaceRelease(rgb);
                if (!ctx) { refused(nil); return; }
                CGContextDrawImage(ctx,CGRectMake(0,0,w,h),source);
                CGContextSetRGBFillColor(ctx,0,0,0,1);
                for (NSDictionary *r in [pre[@"rects"] arrayByAddingObjectsFromArray:post[@"rects"]]) {
                    double x = [r[@"x"] doubleValue], y = [r[@"y"] doubleValue];
                    double rw = [r[@"width"] doubleValue], rh = [r[@"height"] doubleValue];
                    CGRect mask = CGRectMake(x*w/vw,(vh-y-rh)*h/vh,rw*w/vw,rh*h/vh);
                    CGContextFillRect(ctx,CGRectIntegral(CGRectInset(mask,-2,-2)));
                }
                CGImageRef masked = CGBitmapContextCreateImage(ctx);
                CGContextRelease(ctx);
                if (!masked) { refused(nil); return; }
                NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:masked];
                CGImageRelease(masked);
                NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                if (!png || png.length > 720*1024) { refused(nil); return; }
                [self settle:@{@"png":[png base64EncodedStringWithOptions:0],
                               @"citation":pre[@"citation"] ?: NSNull.null}];
            }];
        }];
    }];
}
- (void)performAgent:(NSDictionary *)cmd reply:(Reply)reply {
    NSString *op = cmd[@"op"];
    if (_agent || _dialog || !self.ready || !self.shown || _web.loading ||
        [cmd[@"docEpoch"] unsignedIntegerValue] != _docEpoch ||
        ![cmd[@"origin"] isEqual:self.origin]) {
        reply(@{@"phase":@"refused_not_sent",@"code":@"STALE_SNAPSHOT"}); return;
    }
    if ([_web.window.firstResponder respondsToSelector:@selector(hasMarkedText)] &&
        [(id<NSTextInputClient>)_web.window.firstResponder hasMarkedText]) {
        reply(@{@"phase":@"refused_not_sent",@"code":@"USER_COMPOSING"}); return;
    }
    if ([op isEqual:@"capture"] || [op isEqual:@"pick"]) {
        // A late completion can only release its own mask, never its successor's.
        NSMutableDictionary *request = [cmd mutableCopy];
        request[@"token"] = NSUUID.UUID.UUIDString;
        cmd = request;
    }
    _agent = cmd; _agentReply = reply;
    __weak ARealBrowserSlot *weak = self;
    _dialogPolicy = ^(NSDictionary *description, void (^respond)(BOOL,NSString *)) {
        weak.dialogEffect = description[@"kind"];
        respond([cmd[@"dialogPolicy"] isEqual:@"accept"],nil);
    };
    if ([op isEqual:@"capture"] || [op isEqual:@"pick"]) {
        [self blackout:cmd]; return;
    }
    if ([op isEqual:@"navigate"]) {
        NSURL *url = [NSURL URLWithString:cmd[@"url"]];
        if (!safeURL(url)) { [self settle:@{@"phase":@"refused_not_sent",@"code":@"URL_BLOCKED"}]; return; }
        _dispatched = YES;
        _agentNavigation = [_web loadRequest:[NSURLRequest requestWithURL:url]];
        if (!_agentNavigation) [self abortAgent];
        return;
    }
    [self world:cmd done:^(NSDictionary *result) {
        if (self.agent != cmd || self.agentNavigation || self.expectNavigation) return;
        if (!result) { [self abortAgent]; return; }
        self.dispatched = [result[@"dispatched"] boolValue];
        if (!self.dispatched) { [self settle:result]; return; }
        // A synchronous DOM click can enqueue a main-frame navigation. Cross the
        // next WebContent event loop before accepting a non-navigating effect.
        [self.web callAsyncJavaScript:@"await new Promise(r=>setTimeout(r,0)); return true"
            arguments:@{} inFrame:nil inContentWorld:WKContentWorld.defaultClientWorld
            completionHandler:^(id ok,NSError *err) {
                if (self.agent != cmd || self.agentNavigation || self.expectNavigation) return;
                if (err || !ok) [self abortAgent]; else [self settle:result];
            }];
    }];
}
