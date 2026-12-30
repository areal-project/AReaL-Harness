#import <WebKit/WebKit.h>
#import <arpa/inet.h>
#import "CookieImport.h"
#import "World.h"

// Only the reservation table crosses the JS/AppKit thread boundary. Everything
// touching a view (including late completions) runs on the main queue.
static NSMutableDictionary<NSString *, NSDictionary *> *reservations;
static const NSUInteger limit = 4 * 1024 * 1024;
typedef void (*Completion)(void *, const char *);
typedef void (^Reply)(NSDictionary *);
static NSDictionary *failure(NSString *code) { return @{@"error":code}; }
@interface ARealPendingReply : NSObject
@property (nonatomic, copy) Reply reply;
@property (nonatomic) BOOL tracksWritten;
@property (nonatomic) NSUInteger written;
@end
@implementation ARealPendingReply
@end
static NSDictionary *terminalFailure(NSString *code, ARealPendingReply *pending) {
    if (pending && pending.tracksWritten) {
        return @{@"error":code, @"written":@(pending.written)};
    }
    return failure(code);
}
static NSDictionary *decode(const char *raw) {
    NSData *data = [NSData dataWithBytes:raw length:strlen(raw)];
    return [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
}

API_AVAILABLE(macos(14.0))
static NSUUID *mainStoreIdentifier(void) {
#ifdef AREAL_SLOT_TEST_STORE
    return AREAL_SLOT_TEST_STORE;
#else
    static NSString *const BROWSER_MAIN_STORE_UUID = @"76B58D9B-51AF-4CFD-B671-70898B5E356B";
    return [[NSUUID alloc] initWithUUIDString:BROWSER_MAIN_STORE_UUID];
#endif
}

static NSMutableSet<NSNumber *> *ports;
static uint64_t requiredPolicyGen;
static BOOL connected;
static BOOL loopback(NSString *host) {
    NSString *name = [host.lowercaseString stringByTrimmingCharactersInSet:
        [NSCharacterSet characterSetWithCharactersInString:@"[]."]];
    if ([name isEqual:@"localhost"] || [name hasSuffix:@".localhost"]) return YES;
    struct in_addr v4;
    struct in6_addr v6;
    if (inet_aton(name.UTF8String, &v4))
        return (ntohl(v4.s_addr) >> 24) == 127 || v4.s_addr == 0;
    return inet_pton(AF_INET6, name.UTF8String, &v6) == 1 &&
        (IN6_IS_ADDR_LOOPBACK(&v6) || IN6_IS_ADDR_UNSPECIFIED(&v6) ||
         (IN6_IS_ADDR_V4MAPPED(&v6) &&
          (v6.s6_addr[12] == 127 || (v6.s6_addr[12] == 0 && v6.s6_addr[13] == 0 &&
                                    v6.s6_addr[14] == 0 && v6.s6_addr[15] == 0))));
}

// The network denylist above deliberately covers aliases and unspecified
// addresses. Only the exact loopback set approved by Core can inherit a plan.
static BOOL agentLoopback(NSString *host) {
    if (!host.length) return NO;
    if ([host.lowercaseString isEqual:@"localhost"]) return YES;
    NSString *ip = [host stringByTrimmingCharactersInSet:
        [NSCharacterSet characterSetWithCharactersInString:@"[]"]];
    struct in_addr v4;
    struct in6_addr v6;
    if (inet_pton(AF_INET, ip.UTF8String, &v4) == 1) return (ntohl(v4.s_addr) >> 24) == 127;
    return inet_pton(AF_INET6, ip.UTF8String, &v6) == 1 && IN6_IS_ADDR_LOOPBACK(&v6);
}

static BOOL safeURL(NSURL *url) {
    if (!url.host.length || url.user || url.password || url.absoluteString.length > 4096) return NO;
    BOOL tls = [url.scheme.lowercaseString isEqual:@"https"];
    if (!tls && ![url.scheme.lowercaseString isEqual:@"http"]) return NO;
    NSNumber *port = url.port ?: (tls ? @443 : @80);
    return ![ports containsObject:port] || !loopback(url.host);
}

static NSDictionary *rule(NSString *pattern) {
    return @{@"trigger":@{@"url-filter":pattern}, @"action":@{@"type":@"block"}};
}

// WebKit content extensions implement a restricted regex dialect (no
// alternation). Match canonical IPv4 and bracketed IPv6, including v4-mapped
// addresses. Cover credentials in subresource URLs as well as navigations.
static NSArray *rules(void) {
    NSMutableArray *result = [NSMutableArray array];
    for (NSNumber *port in ports) {
        for (NSString *scheme in @[@"http", @"ws"]) {
            for (NSString *host in @[@"localhost\\.?", @"[^/:]+\\.localhost\\.?",
                 @"127\\.[0-9]+\\.[0-9]+\\.[0-9]+", @"0\\.0\\.0\\.0",
                 @"\\[[0:]+1\\]", @"\\[::\\]", @"\\[[0:]+ffff:7f[0-9a-f]+:[0-9a-f]+\\]",
                 @"\\[[0:]+ffff:0+:0+\\]", @"\\[[0:]+ffff:0\\.0\\.0\\.0\\]",
                 @"\\[[0:]+ffff:127\\.[0-9]+\\.[0-9]+\\.[0-9]+\\]"]) {
                NSString *prefix = [NSString stringWithFormat:@"^%@s?://([^/]*@)?%@", scheme, host];
                [result addObject:rule([prefix stringByAppendingFormat:@":%@/", port])];
                if (port.intValue == 80 || port.intValue == 443) {
                    [result addObject:rule([NSString stringWithFormat:@"^%@%@://([^/]*@)?%@/",
                        scheme, port.intValue == 443 ? @"s" : @"", host])];
                }
            }
        }
    }
    return result;
}

@class ARealBrowserSlot;
static NSMutableDictionary<NSString *, ARealBrowserSlot *> *slots;
static __weak ARealBrowserSlot *popupOwner;
static WKContentRuleList *suspension;
static WKContentRuleList *activeRules;
static BOOL compileFailed;
static NSMutableArray<void (^)(void (^)(void))> *mainStoreQueue;
static BOOL mainStoreBusy;
static uint64_t mainStoreClearSeq;
static uint64_t mainStoreAllClearGen;
static NSMutableDictionary<NSString *, NSNumber *> *mainStoreDomainClearSeq;

static uint64_t domainClearSeqForScope(AREALCookieScope *scope) {
    if (!scope || !mainStoreDomainClearSeq) return 0;
    if (scope.exactHostOnly) {
        return [mainStoreDomainClearSeq[scope.activeUrlHost] unsignedLongLongValue];
    }
    uint64_t maxSeq = [mainStoreDomainClearSeq[scope.registrableDomain] unsignedLongLongValue];
    NSArray<NSString *> *labels = [scope.activeUrlHost componentsSeparatedByString:@"."];
    for (NSUInteger k = 2; k <= labels.count; k++) {
        NSString *suffix = [[labels subarrayWithRange:NSMakeRange(labels.count - k, k)] componentsJoinedByString:@"."];
        uint64_t seq = [mainStoreDomainClearSeq[suffix] unsignedLongLongValue];
        if (seq > maxSeq) maxSeq = seq;
    }
    return maxSeq;
}

static BOOL hasClearInvalidatedScope(AREALCookieScope *scope, uint64_t frozenAllGen, uint64_t frozenDomainSeq) {
    if (mainStoreAllClearGen != frozenAllGen) return YES;
    return domainClearSeqForScope(scope) != frozenDomainSeq;
}

static void drainMainStoreQueue(void) {
    if (mainStoreBusy || !mainStoreQueue.count) return;
    void (^next)(void (^)(void)) = mainStoreQueue.firstObject;
    [mainStoreQueue removeObjectAtIndex:0];
    mainStoreBusy = YES;
    __block BOOL finished = NO;
    void (^done)(void) = ^{
        if (finished) return;
        finished = YES;
        mainStoreBusy = NO;
        drainMainStoreQueue();
    };
    next(done);
}

static void enqueueMainStoreOp(void (^op)(void (^done)(void))) {
    if (!mainStoreQueue) mainStoreQueue = [NSMutableArray array];
    [mainStoreQueue addObject:[op copy]];
    drainMainStoreQueue();
}

API_AVAILABLE(macos(14.0))
@interface ARealBrowserSlot : NSObject <WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler>
@property NSString *token;
@property NSNumber *generation;
@property WKWebView *web;
@property WKWebView *child;
@property NSPanel *panel;
@property BOOL parked;
@property NSUInteger parkEpoch;
@property BOOL disposed;
@property NSUInteger docEpoch, committedDocEpoch;
@property NSDictionary *agent;
@property (copy) Reply agentReply;
@property WKNavigation *agentNavigation;
@property BOOL dispatched, expectNavigation, navigationCommitted;
@property NSString *dialogEffect;
@property NSMutableArray *diagnostics;
- (void)abortAgent;
@property uint64_t policyReadyGen;
@property NSMutableDictionary<NSString *, ARealPendingReply *> *pending;
@property NSMutableDictionary *state;
@property NSDictionary *deferredLoad;
@property (copy) void (^dialog)(BOOL, NSString *);
@property (copy) void (^dialogPolicy)(NSDictionary *, void (^)(BOOL, NSString *));
- (void)dispose;
- (void)suspend;
- (void)attach;
- (void)execute:(NSDictionary *)request reply:(Reply)reply;
@end

static void compile(NSString *name, NSArray *ruleset, void (^done)(WKContentRuleList *)) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:ruleset options:0 error:nil];
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    [WKContentRuleListStore.defaultStore compileContentRuleListForIdentifier:name
        encodedContentRuleList:json completionHandler:^(WKContentRuleList *list, NSError *error) {
            done(error ? nil : list);
        }];
}

void areal_browser_port(uint16_t port) {
    if (@available(macOS 14, *)) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!ports) ports = [NSMutableSet set];
            if (port) [ports addObject:@(port)];
            connected = port != 0;
            uint64_t gen = ++requiredPolicyGen;
            activeRules = nil;
            compileFailed = NO;
            for (ARealBrowserSlot *slot in slots.allValues) [slot suspend];
            if (!connected) return;
            compile(@"areal-browser-suspend", @[rule(@".*")], ^(WKContentRuleList *deny) {
                if (requiredPolicyGen != gen) return;
                if (!deny) { compileFailed = YES; return; }
                if (!suspension) suspension = deny;
                compile(@"areal-browser-loopback", rules(), ^(WKContentRuleList *list) {
                    if (requiredPolicyGen != gen) return;
                    if (!list) { compileFailed = YES; return; }
                    activeRules = list;
                    for (ARealBrowserSlot *slot in slots.allValues) [slot attach];
                });
            });
        });
    }
}

int areal_browser_register(const char *raw) {
    if (@available(macOS 14, *)) {
        @autoreleasepool {
            NSDictionary *cfg = decode(raw);
            @synchronized (ARealBrowserSlot.class) {
                if (!reservations) reservations = [NSMutableDictionary dictionary];
                NSString *token = cfg[@"slotToken"];
                if (reservations[token]) {
                    // Poison an ambiguous reservation before either holder can claim it.
                    reservations[token] = @{@"invalid":@YES, @"viewGen":reservations[token][@"viewGen"]};
                    return 0;
                }
                reservations[token] = cfg;
                return 1;
            }
        }
    }
    return -1;
}

void areal_browser_release(const char *raw, uint64_t gen) {
    if (@available(macOS 14, *)) {
        @autoreleasepool {
            NSString *token = @(raw);
            BOOL claimed;
            @synchronized (ARealBrowserSlot.class) {
                claimed = [reservations[token][@"claimed"] boolValue];
                if (![reservations[token][@"viewGen"] isEqual:@(gen)]) return;
                [reservations removeObjectForKey:token];
            }
            if (!claimed) return;
            dispatch_async(dispatch_get_main_queue(), ^{
                ARealBrowserSlot *slot = slots[token];
                if ([slot.generation isEqual:@(gen)]) [slot dispose];
            });
        }
    }
}

static NSArray *observed(void) {
    return @[@"URL", @"title", @"estimatedProgress", @"canGoBack", @"canGoForward", @"loading"];
}

@implementation ARealBrowserSlot
#import "Agent.h"

+ (WKWebView *)mountSlot:(NSString *)token {
    if (@available(macOS 14, *)) {
        NSDictionary *cfg;
        @synchronized (self) {
            cfg = reservations[token];
            if (!cfg || cfg[@"invalid"] || cfg[@"claimed"] || slots[token] || slots.count >= 4) return nil;
            reservations[token] = @{@"viewGen":cfg[@"viewGen"], @"claimed":@YES};
        }
        if (!slots) slots = [NSMutableDictionary dictionary];
        ARealBrowserSlot *slot = [self new];
        slot.token = token;
        slot.generation = cfg[@"viewGen"];
        slot.pending = [NSMutableDictionary dictionary];
        slot.state = [NSMutableDictionary dictionary];
        slot.diagnostics = [NSMutableArray array];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        config.websiteDataStore = [cfg[@"storePolicy"] isEqual:@"ephemeral"]
            ? WKWebsiteDataStore.nonPersistentDataStore : [WKWebsiteDataStore dataStoreForIdentifier:mainStoreIdentifier()];
        [config.preferences setValue:cfg[@"inspectable"] forKey:@"developerExtrasEnabled"];
        WKUserContentController *controller = config.userContentController;
        WKContentWorld *world = WKContentWorld.defaultClientWorld;
        [controller addScriptMessageHandler:slot contentWorld:world name:@"arealScroll"];
        [controller addScriptMessageHandler:slot contentWorld:world name:@"arealHistory"];
        [controller addUserScript:[[WKUserScript alloc] initWithSource:agentWorld
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES inContentWorld:world]];
        [controller addScriptMessageHandler:slot name:@"arealDiagnostics"];
        // KVO cannot see state-only history writes. This event can only revoke
        // references. No page-provided data crosses into the execution channel.
        NSString *historyScript = @"(()=>{const signal=dispatchEvent.bind(window), E=Event;"
            "for(const key of ['pushState','replaceState']) {const fn=History.prototype[key];"
            "History.prototype[key]=function(...args){const before=location.href;"
            "const value=Reflect.apply(fn,this,args);"
            "if(location.href===before)signal(new E('areal-history-change'));return value}}})()";
        [controller addUserScript:[[WKUserScript alloc] initWithSource:historyScript
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
        NSString *diagnostics = @"(()=>{let n=0;const log=k=>{if(n++<12)webkit.messageHandlers.arealDiagnostics.postMessage(k)};"
            "const error=console.error;console.error=(...a)=>{log('console.error');return error.apply(console,a)};"
            "addEventListener('unhandledrejection',()=>log('unhandledrejection'));"
            "const f=fetch;window.fetch=async(...a)=>{const r=await f(...a);if(r.status>=400)log('HTTP '+r.status);return r};"
            "const send=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.send=function(...a){this.addEventListener('load',()=>{if(this.status>=400)log('HTTP '+this.status)},{once:true});return send.apply(this,a)}})()";
        [controller addUserScript:[[WKUserScript alloc] initWithSource:diagnostics
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
        NSString *script = @"let scheduled=false; addEventListener('scroll',()=>{if(!scheduled){"
            "scheduled=true;requestAnimationFrame(()=>{scheduled=false;"
            "webkit.messageHandlers.arealScroll.postMessage(scrollY)})}},{passive:true})";
        [controller addUserScript:[[WKUserScript alloc] initWithSource:script
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES inContentWorld:world]];
        slot.web = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:config];
        slot.web.inspectable = [cfg[@"inspectable"] boolValue];
        slot.web.UIDelegate = slot;
        slot.web.navigationDelegate = slot;
        for (NSString *key in observed())
            [slot.web addObserver:slot forKeyPath:key options:NSKeyValueObservingOptionInitial context:NULL];
        slots[token] = slot;
        [slot attach];
        return slot.web;
    }
    return nil;
}

+ (void)disposeView:(WKWebView *)view {
    for (ARealBrowserSlot *slot in slots.allValues)
        if (slot.web == view) { [slot dispose]; return; }
}

- (BOOL)ready {
    return !_disposed && connected && activeRules && _policyReadyGen == requiredPolicyGen;
}

- (void)suspend {
    _policyReadyGen = 0;
    if (suspension) [_web.configuration.userContentController addContentRuleList:suspension];
    [_web stopLoading];
    [_child stopLoading];
}

- (void)attach {
    if (_disposed || !connected || !activeRules) return;
    WKUserContentController *controller = _web.configuration.userContentController;
    [controller addContentRuleList:activeRules];
    [controller removeContentRuleList:suspension];
    _policyReadyGen = requiredPolicyGen;
    if (_deferredLoad) {
        NSDictionary *load = _deferredLoad;
        _deferredLoad = nil;
        [self execute:load reply:^(NSDictionary *unused) { (void)unused; }];
    }
}

- (void)observeValueForKeyPath:(NSString *)key ofObject:(id)object
                       change:(NSDictionary *)change context:(void *)context {
    if ([key isEqual:@"URL"]) {
        NSString *url = _web.URL.absoluteString ?: @"";
        if (_state[@"url"] && ![_state[@"url"] isEqual:url]) [self invalidateDocument];
        _state[@"url"] = url;
    }
    else _state[key] = [_web valueForKey:key] ?: @"";
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if ([message.name isEqual:@"arealHistory"] && message.webView == _web && message.frameInfo.mainFrame) {
        [self invalidateDocument];
        return;
    }
    if ([message.name isEqual:@"arealDiagnostics"] && message.webView == _web && message.frameInfo.mainFrame &&
        [message.body isKindOfClass:NSString.class] && _diagnostics.count<12 &&
        [message.body rangeOfString:@"^(console[.]error|unhandledrejection|HTTP [45][0-9][0-9])$" options:NSRegularExpressionSearch].location != NSNotFound) {
        [_diagnostics addObject:message.body];
    }
    if (message.webView == _web && message.frameInfo.mainFrame &&
        [message.body isKindOfClass:NSNumber.class]) _state[@"scrollY"] = message.body;
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *url = action.request.URL;
    if (_agent && web == _web && (!action.targetFrame || action.targetFrame.mainFrame)) {
        if (!action.targetFrame || !safeURL(url) || ([_agent[@"loopbackOnly"] boolValue] && !agentLoopback(url.host))) {
            decide(WKNavigationActionPolicyCancel); [self blockedTransition]; return;
        }
        if ([_agent[@"op"] isEqual:@"act"]) {
            NSURLComponents *current = [NSURLComponents componentsWithURL:web.URL resolvingAgainstBaseURL:YES];
            NSURLComponents *target = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:YES];
            BOOL fragment = target.fragment != nil && action.navigationType != WKNavigationTypeReload &&
                            [action.request.HTTPMethod isEqual:@"GET"];
            current.fragment = nil;
            target.fragment = nil;
            if (!fragment || ![target.URL isEqual:current.URL]) _expectNavigation = YES;
        }
    }
    BOOL bootstrap = web == _child && !web.URL && [url.absoluteString isEqual:@"about:blank"];
    BOOL allowed = self.ready && (bootstrap || safeURL(url));
    if (!allowed && action.targetFrame.mainFrame) _state[@"error"] = @"Navigation blocked";
    decide(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationResponse:(WKNavigationResponse *)response
    decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    if (web == _web && response.isForMainFrame && [_agent[@"loopbackOnly"] boolValue] && !agentLoopback(response.response.URL.host)) {
        decide(WKNavigationResponsePolicyCancel); [self blockedTransition]; return;
    }
    BOOL allowed = self.ready && safeURL(response.response.URL);
    if (!allowed && response.isForMainFrame) _state[@"error"] = @"Navigation blocked";
    decide(allowed ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (void)webView:(WKWebView *)web didStartProvisionalNavigation:(WKNavigation *)nav {
    if (web != _web) return;
    [self invalidateDocument];
    if (_expectNavigation && !_agentNavigation) { _agentNavigation = nav; _dispatched = YES; }
    if (_agentNavigation && nav != _agentNavigation) [self abortAgent];
}
- (void)webView:(WKWebView *)web didReceiveServerRedirectForProvisionalNavigation:(WKNavigation *)nav {
    if (web == _web && nav == _agentNavigation && [_agent[@"loopbackOnly"] boolValue] && !agentLoopback(web.URL.host)) {
        [web stopLoading]; [self blockedTransition];
    }
}
- (void)webView:(WKWebView *)web didCommitNavigation:(WKNavigation *)navigation {
    if (web == _web) {
        if (_dialog) _dialog(NO, nil);
        _state[@"error"] = nil;
        _state[@"scrollY"] = @0;
        [_diagnostics removeAllObjects];
        [self invalidateDocument];
        _committedDocEpoch = _docEpoch;
        if (navigation && _dispatched && _agentNavigation == navigation)
            _navigationCommitted = YES;
    }
}

- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)nav {
    if (web == _web && nav && nav == _agentNavigation && _navigationCommitted)
        [self settle:@{@"navigationCommitted":@YES}];
}

- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)nav
      withError:(NSError *)error {
    if (web == _web && nav && nav == _agentNavigation && _dispatched) {
        [self invalidateDocument];
        [self settle:@{@"phase":@"failed_after_dispatch",@"code":@"PROVISIONAL_FAILURE",
                       @"navigationCommitted":@NO,@"provisionalFailure":@YES}];
    }
    if (error.code != NSURLErrorCancelled) _state[@"error"] = @"Page unavailable";
}

- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)nav withError:(NSError *)error {
    if (web == _web && nav && nav == _agentNavigation) {
        if (_navigationCommitted)
            [self settle:@{@"phase":@"failed_after_dispatch",@"code":@"NAVIGATION_FAILED",
                           @"navigationCommitted":@YES,@"provisionalFailure":@NO}];
        else [self abortAgent];
    }
    if (error.code != NSURLErrorCancelled) _state[@"error"] = @"Page unavailable";
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web {
    if (web == _child) [self webViewDidClose:web];
    else {
        if (_child) [self webViewDidClose:_child];
        if (_dialog) _dialog(NO, nil);
        [self invalidateDocument]; [self abortAgent];
        _state[@"error"] = @"ERR_NSH_WEBVIEW_TERMINATED";
    }
}

- (WKWebView *)webView:(WKWebView *)web createWebViewWithConfiguration:(WKWebViewConfiguration *)cfg
    forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    NSURL *url = action.request.URL;
    if (!self.ready || _parked || web != _web) return nil;
    if (action.navigationType == WKNavigationTypeLinkActivated && !action.targetFrame) {
        if (safeURL(url)) _state[@"onNewWindow"] = url.absoluteString;
        return nil;
    }
    if (popupOwner || (url && !safeURL(url) && ![url.absoluteString isEqual:@"about:blank"])) return nil;
    // WebKit supplies the opener's content controller and store. Never swap
    // in our own configuration (doing so breaks window.opener).
    if (cfg.userContentController != web.configuration.userContentController ||
        cfg.websiteDataStore != web.configuration.websiteDataStore) return nil;
    popupOwner = self;
    _child = [[WKWebView alloc] initWithFrame:NSMakeRect(0,0,580,680) configuration:cfg];
    _child.inspectable = web.inspectable;
    _child.UIDelegate = self;
    _child.navigationDelegate = self;
    _panel = [[NSPanel alloc] initWithContentRect:_child.frame
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskResizable | NSWindowStyleMaskClosable
        backing:NSBackingStoreBuffered defer:NO];
    _panel.releasedWhenClosed = NO;
    _panel.contentView = _child;
    _panel.delegate = (id<NSWindowDelegate>)self;
    [_panel center];
    [_panel makeKeyAndOrderFront:nil];
    return _child;
}

- (void)windowWillClose:(NSNotification *)note {
    if (note.object == _panel) [self webViewDidClose:_child];
}

- (void)webViewDidClose:(WKWebView *)web {
    if (!web || web != _child) return;
    _child.navigationDelegate = nil;
    _child.UIDelegate = nil;
    [_child stopLoading];
    _panel.delegate = nil;
    [_panel orderOut:nil];
    _panel.contentView = nil;
    _panel = nil;
    _child = nil;
    popupOwner = nil;
    if (_dialog) _dialog(NO, nil);
}

- (void)show:(NSString *)kind text:(NSString *)message initial:(NSString *)initial
        done:(void (^)(BOOL, NSString *))done {
    if (_disposed || _dialog) { done(NO,nil); return; }
    NSDictionary *description = @{@"kind":kind, @"message":message ?: @"", @"initial":initial ?: @""};
    __weak ARealBrowserSlot *weak = self;
    __block BOOL resolved = NO;
    _dialog = ^(BOOL accepted, NSString *value) {
        if (resolved) return;
        resolved = YES;
        // Clearing slot.dialog may release this block and its captured completion.
        void (^finish)(BOOL, NSString *) = done;
        ARealBrowserSlot *slot = weak;
        slot.state[@"dialog"] = nil;
        slot.dialog = nil;
        finish(accepted, value);
    };
    if (_dialogPolicy) _dialogPolicy(description, _dialog);
    else _state[@"dialog"] = description;
}

- (void)webView:(WKWebView *)web runJavaScriptAlertPanelWithMessage:(NSString *)message
    initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))done {
    [self show:@"alert" text:message initial:nil done:^(BOOL ok, NSString *value){ (void)ok; (void)value; done(); }];
}
- (void)webView:(WKWebView *)web runJavaScriptConfirmPanelWithMessage:(NSString *)message
    initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))done {
    [self show:@"confirm" text:message initial:nil done:^(BOOL ok, NSString *value){ (void)value; done(ok); }];
}
- (void)webView:(WKWebView *)web runJavaScriptTextInputPanelWithPrompt:(NSString *)message
    defaultText:(NSString *)text initiatedByFrame:(WKFrameInfo *)frame
    completionHandler:(void (^)(NSString *))done {
    [self show:@"prompt" text:message initial:text done:^(BOOL ok, NSString *value){ done(ok ? value : nil); }];
}

- (void)park:(BOOL)hidden {
    if (hidden || _parked != hidden) _parkEpoch++;
    if (hidden) {
        for (WKWebView *view in (_child ? @[_web,_child] : @[_web])) {
            NSResponder *focus = view.window.firstResponder;
            if ([focus isKindOfClass:NSView.class] && [(NSView *)focus isDescendantOf:view]) {
                [[(NSView *)focus inputContext] discardMarkedText];
                [view.window makeFirstResponder:view.window.contentView];
            }
        }
        [_panel orderOut:nil];
    } else if (_parked) [_panel orderFront:nil];
    _parked = hidden;
    _web.hidden = hidden;
}

- (void)dispose {
    if (_disposed) return;
    _disposed = YES;
    [self abortAgent];
    [slots removeObjectForKey:_token];
    @synchronized (ARealBrowserSlot.class) {
        if ([reservations[_token][@"viewGen"] isEqual:_generation])
            [reservations removeObjectForKey:_token];
    }
    [self park:YES];
    [self webViewDidClose:_child];
    if (_dialog) _dialog(NO, nil);
    for (ARealPendingReply *entry in _pending.allValues) {
        entry.reply(terminalFailure(@"CANCELLED", entry));
    }
    _deferredLoad = nil;
    for (NSString *key in observed()) [_web removeObserver:self forKeyPath:key];
    _web.navigationDelegate = nil;
    _web.UIDelegate = nil;
    WKUserContentController *controller = _web.configuration.userContentController;
    [controller removeScriptMessageHandlerForName:@"arealScroll" contentWorld:WKContentWorld.defaultClientWorld];
    [controller removeScriptMessageHandlerForName:@"arealHistory" contentWorld:WKContentWorld.defaultClientWorld];
    [controller removeScriptMessageHandlerForName:@"arealDiagnostics"];
    [controller removeAllUserScripts];
    [controller removeAllContentRuleLists];
    [_web stopLoading];
    [_web removeFromSuperview];
}

- (void)clear:(NSString *)scope reply:(Reply)reply {
    // A private slot must never operate on the shared profile, even on a direct command.
    WKWebsiteDataStore *store = _web.configuration.websiteDataStore;
    if (!store.persistent || ![store.identifier isEqual:mainStoreIdentifier()]) {
        reply(failure(@"UNSUPPORTED_OPERATION"));
        return;
    }
    BOOL clearAll = [scope isEqual:@"all"];
    NSString *host = _web.URL.host.lowercaseString;
    if (!clearAll && (!host.length || ![scope isEqual:@"domain"])) {
        reply(failure(@"Invalid site"));
        return;
    }
    // Bump clear invalidation counters synchronously at main-queue admission so
    // any in-flight importCookies paused in preparation or mid-batch cancels
    // immediately and can never resurrect cleared cookies.
    uint64_t seq = ++mainStoreClearSeq;
    if (clearAll) {
        mainStoreAllClearGen = seq;
    } else {
        if (!mainStoreDomainClearSeq) mainStoreDomainClearSeq = [NSMutableDictionary dictionary];
        AREALCookieScope *clearScope = arealResolveCookieScope(host);
        if (clearScope) {
            mainStoreDomainClearSeq[clearScope.registrableDomain] = @(seq);
            mainStoreDomainClearSeq[clearScope.activeUrlHost] = @(seq);
        } else {
            mainStoreAllClearGen = seq;
        }
    }
    __weak ARealBrowserSlot *weak = self;
    enqueueMainStoreOp(^(void (^done)(void)) {
        ARealBrowserSlot *live = weak;
        if (!live || live.disposed) {
            done();
            reply(failure(@"CANCELLED"));
            return;
        }
        WKWebsiteDataStore *liveStore = live.web.configuration.websiteDataStore;
        if (!liveStore.persistent || ![liveStore.identifier isEqual:mainStoreIdentifier()]) {
            done();
            reply(failure(@"UNSUPPORTED_OPERATION"));
            return;
        }
        NSSet *types = WKWebsiteDataStore.allWebsiteDataTypes;
        if (clearAll) {
            [liveStore removeDataOfTypes:types modifiedSince:NSDate.distantPast completionHandler:^{
                done();
                reply(@{});
            }];
            return;
        }
        [liveStore fetchDataRecordsOfTypes:types completionHandler:^(NSArray<WKWebsiteDataRecord *> *records) {
            if (!weak || weak.disposed) {
                done();
                return;
            }
            NSMutableArray *matching = [NSMutableArray array];
            for (WKWebsiteDataRecord *record in records) {
                NSString *name = record.displayName.lowercaseString;
                if ([name isEqual:host] || [host hasSuffix:[@"." stringByAppendingString:name]])
                    [matching addObject:record];
            }
            [liveStore removeDataOfTypes:types forDataRecords:matching completionHandler:^{
                done();
                reply(@{});
            }];
        }];
    });
}

- (void)importChromeCookies:(NSDictionary *)request reply:(Reply)reply {
    WKWebsiteDataStore *store = _web.configuration.websiteDataStore;
    if (!store.persistent || ![store.identifier isEqual:mainStoreIdentifier()]) {
        reply(failure(@"UNSUPPORTED_OPERATION"));
        return;
    }
    NSNumber *expectedDocEpoch = request[@"expectedDocEpoch"];
    NSString *expectedOrigin = request[@"expectedOrigin"];
    BOOL consentMatches =
        !_disposed &&
        self.ready &&
        !_parked &&
        !_web.isHiddenOrHasHiddenAncestor &&
        !_web.loading &&
        _state[@"error"] == nil &&
        [expectedDocEpoch isKindOfClass:NSNumber.class] &&
        expectedDocEpoch.unsignedIntegerValue == _docEpoch &&
        [expectedOrigin isKindOfClass:NSString.class] &&
        [expectedOrigin isEqual:self.origin];
    if (!consentMatches) {
        reply(@{@"status":@"cancelled", @"written":@0, @"skipped":@0, @"failed":@0});
        return;
    }
    NSURL *activeURL = _web.URL;
    NSString *scheme = activeURL.scheme.lowercaseString;
    if (!activeURL || !activeURL.host.length ||
        (![scheme isEqual:@"http"] && ![scheme isEqual:@"https"])) {
        reply(@{@"status":@"unsupported", @"written":@0, @"skipped":@0, @"failed":@0});
        return;
    }
    AREALCookieScope *scope = arealResolveCookieScope(activeURL.host);
    if (!scope) {
        reply(@{@"status":@"unsupported", @"written":@0, @"skipped":@0, @"failed":@0});
        return;
    }
    NSString *frozenDbPath = [arealDefaultChromeCookiesPath() copy];
    if (!frozenDbPath.length) {
        reply(@{@"status":@"unsupported", @"written":@0, @"skipped":@0, @"failed":@0});
        return;
    }
    // Freeze the complete identity, consent, scope and clear-generation tuple on
    // the main queue before leaving for background SQLite/Keychain work.
    NSString *frozenToken = [_token copy];
    NSNumber *frozenViewGen = _generation;
    NSUInteger frozenDocEpoch = _docEpoch;
    NSUInteger frozenParkEpoch = _parkEpoch;
    NSString *frozenOrigin = [self.origin copy];
    NSUUID *frozenStoreId = [store.identifier copy];
    NSString *frozenRequestId = [request[@"requestId"] copy];
    ARealPendingReply *pendingEntry = frozenRequestId ? _pending[frozenRequestId] : nil;
    if (pendingEntry && pendingEntry.reply == reply) {
        pendingEntry.tracksWritten = YES;
    } else {
        pendingEntry = nil;
    }
    uint64_t frozenAllClearGen = mainStoreAllClearGen;
    uint64_t frozenDomainClearSeq = domainClearSeqForScope(scope);
    __weak ARealBrowserSlot *weak = self;

    WKWebsiteDataStore *(^validatedStore)(void) = ^WKWebsiteDataStore * {
        ARealBrowserSlot *live = slots[frozenToken];
        ARealBrowserSlot *orig = weak;
        if (!live || !orig || live != orig || live.disposed || !live.ready) return nil;
        if (live.parked || live.web.isHiddenOrHasHiddenAncestor) return nil;
        if (live.parkEpoch != frozenParkEpoch) return nil;
        if (live.web.loading || live.state[@"error"] != nil) return nil;
        if (![live.generation isEqual:frozenViewGen]) return nil;
        if (live.docEpoch != frozenDocEpoch) return nil;
        if (![live.origin isEqual:frozenOrigin]) return nil;
        if (hasClearInvalidatedScope(scope, frozenAllClearGen, frozenDomainClearSeq)) return nil;
        if (frozenRequestId && (!pendingEntry || live.pending[frozenRequestId] != pendingEntry)) return nil;
        WKWebsiteDataStore *liveStore = live.web.configuration.websiteDataStore;
        if (!liveStore.persistent || ![liveStore.identifier isEqual:frozenStoreId]) return nil;
        return liveStore;
    };

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        AREALCookieImportBatch *batch = arealPrepareChromeCookieImport(frozenDbPath, scope);
#ifdef AREAL_SLOT_TEST_STORE
        arealCookieImportInvokeBeforeWriteHook();
#endif
        dispatch_async(dispatch_get_main_queue(), ^{
            if (![batch.status isEqual:@"ok"]) {
                reply(@{@"status":batch.status, @"written":@0,
                        @"skipped":@(batch.skipped), @"failed":@(batch.failed)});
                return;
            }
            if (!validatedStore()) {
                reply(@{@"status":@"cancelled", @"written":@0,
                        @"skipped":@(batch.skipped), @"failed":@(batch.failed)});
                return;
            }
            enqueueMainStoreOp(^(void (^done)(void)) {
                if (!validatedStore()) {
                    done();
                    reply(@{@"status":@"cancelled", @"written":@0,
                            @"skipped":@(batch.skipped), @"failed":@(batch.failed)});
                    return;
                }
                if (batch.cookies.count == 0) {
                    done();
                    reply(@{@"status":@"ok", @"written":@0,
                            @"skipped":@(batch.skipped), @"failed":@(batch.failed)});
                    return;
                }
                NSArray<NSHTTPCookie *> *items = batch.cookies;
                NSUInteger skippedCount = batch.skipped;
                NSUInteger failedCount = batch.failed;
                __block void (^writeNext)(NSUInteger, NSUInteger);
                __block __weak void (^weakWriteNext)(NSUInteger, NSUInteger);
                void (^finishBatch)(NSDictionary *) = ^(NSDictionary *result) {
                    writeNext = nil;
                    done();
                    reply(result);
                };
                writeNext = ^(NSUInteger index, NSUInteger written) {
                    if (index >= items.count) {
                        finishBatch(@{@"status":@"ok", @"written":@(written),
                                      @"skipped":@(skippedCount), @"failed":@(failedCount)});
                        return;
                    }
                    WKWebsiteDataStore *liveStore = validatedStore();
                    if (!liveStore) {
                        finishBatch(@{@"status":@"cancelled", @"written":@(written),
                                      @"skipped":@(skippedCount), @"failed":@(failedCount)});
                        return;
                    }
                    NSHTTPCookie *cookie = items[index];
                    [liveStore.httpCookieStore setCookie:cookie completionHandler:^{
                        void (^advance)(void) = ^{
                            NSUInteger nextWritten = written + 1;
                            if (pendingEntry) pendingEntry.written = nextWritten;
                            void (^proceed)(void) = ^{
                                void (^nextStep)(NSUInteger, NSUInteger) = weakWriteNext;
                                if (nextStep) {
                                    nextStep(index + 1, nextWritten);
                                } else {
                                    finishBatch(@{@"status":@"cancelled", @"written":@(nextWritten),
                                                  @"skipped":@(skippedCount), @"failed":@(failedCount)});
                                }
                            };
#ifdef AREAL_SLOT_TEST_STORE
                            arealCookieImportInvokeAfterCookieWriteHook(index, proceed);
#else
                            proceed();
#endif
                        };
                        if (NSThread.isMainThread) advance();
                        else dispatch_async(dispatch_get_main_queue(), advance);
                    }];
                };
                weakWriteNext = writeNext;
                writeNext(0, 0);
            });
        });
    });
}

- (void)snapshot:(NSDictionary *)options reply:(Reply)reply {
    WKSnapshotConfiguration *cfg = [WKSnapshotConfiguration new];
    cfg.afterScreenUpdates = [options[@"afterScreenUpdates"] boolValue];
    NSDictionary *rect = options[@"rect"];
    if (rect) cfg.rect = NSMakeRect([rect[@"x"] doubleValue], [rect[@"y"] doubleValue],
                                   [rect[@"width"] doubleValue], [rect[@"height"] doubleValue]);
    [_web takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage *image, NSError *error) {
        if (!image || error) { reply(failure(@"Snapshot unavailable")); return; }
        NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        reply(png && png.length <= limit * 3 / 4
            ? @{@"png":[png base64EncodedStringWithOptions:0]} : failure(@"Snapshot too large"));
    }];
}

- (void)execute:(NSDictionary *)request reply:(Reply)reply {
    NSString *op = request[@"op"];
    if ([op isEqual:@"state"]) {
        NSMutableDictionary *result = [_state mutableCopy];
        result[@"ready"] = @(self.ready);
        result[@"pinned"] = @(_child != nil || _dialog != nil || _agent != nil);
        result[@"docEpoch"] = @(_docEpoch); result[@"origin"] = self.origin;
        result[@"policyReadyGen"] = @(_policyReadyGen);
        result[@"requiredPolicyGen"] = @(requiredPolicyGen);
        if (!connected || compileFailed) result[@"error"] = @"Browser network policy unavailable";
        _state[@"onNewWindow"] = nil;
        reply(result);
        return;
    }
    if ([op isEqual:@"agent"]) {
        [self performAgent:request[@"command"] reply:reply]; return;
    }
    if (_agent && ![op isEqual:@"park"]) { reply(failure(@"BROWSER_CAPACITY_BUSY")); return; }
    if ([op isEqual:@"park"]) [self park:[request[@"hidden"] boolValue]];
    else if ([op isEqual:@"stop"]) {
        _deferredLoad = nil;
        [_web stopLoading];
    } else if ([op isEqual:@"dialog"]) {
        if (_dialog) _dialog([request[@"accept"] boolValue], request[@"text"]);
    } else if ([op isEqual:@"clearSiteData"]) {
        [self clear:request[@"scope"] reply:reply];
        return;
    } else if ([op isEqual:@"importChromeCookies"]) {
        [self importChromeCookies:request reply:reply];
        return;
    } else if (!self.ready) {
        if (connected && !compileFailed && [@[@"navigate",@"back",@"forward",@"reload"] containsObject:op]) {
            _deferredLoad = request;
        } else { reply(failure(@"Browser network policy unavailable")); return; }
    } else if ([op isEqual:@"navigate"]) {
        NSURL *url = [NSURL URLWithString:request[@"url"]];
        if (!safeURL(url)) { _state[@"error"] = @"Navigation blocked"; reply(failure(@"Navigation blocked")); return; }
        _state[@"error"] = nil;
        [_web loadRequest:[NSURLRequest requestWithURL:url]];
    } else if ([op isEqual:@"back"]) [_web goBack];
    else if ([op isEqual:@"forward"]) [_web goForward];
    else if ([op isEqual:@"reload"]) [_web reload];
    else if ([op isEqual:@"external"]) {
        if (!safeURL(_web.URL) || ![NSWorkspace.sharedWorkspace openURL:_web.URL]) {
            reply(failure(@"Cannot open URL")); return;
        }
    } else if ([op isEqual:@"inspect"]) {
        // Public WebKit SDK exposes inspectability, not a showInspector API.
        SEL inspector = NSSelectorFromString(@"_inspector");
        SEL show = NSSelectorFromString(@"show");
        id tools = nil;
        if (_web.inspectable && [_web respondsToSelector:inspector])
            tools = ((id (*)(id, SEL))[_web methodForSelector:inspector])(_web, inspector);
        if (![tools respondsToSelector:show]) { reply(failure(@"Use Safari’s Develop menu to inspect this tab")); return; }
        ((void (*)(id, SEL))[tools methodForSelector:show])(tools, show);
    } else if ([op isEqual:@"evaluate"]) {
        [_web evaluateJavaScript:request[@"script"] inFrame:nil inContentWorld:WKContentWorld.defaultClientWorld
            completionHandler:^(id value, NSError *error) {
                reply(error ? failure(@"Evaluation failed") : @{@"value":value ?: NSNull.null});
            }];
        return;
    } else if ([op isEqual:@"takeSnapshot"]) {
        [self snapshot:request reply:reply];
        return;
    } else { reply(failure(@"Unsupported operation")); return; }
    reply(@{});
}
@end

static void finish(void *context, Completion done, NSDictionary *value) {
    NSData *data = [NSJSONSerialization isValidJSONObject:value]
        ? [NSJSONSerialization dataWithJSONObject:value options:0 error:nil] : nil;
    NSString *result = data && data.length <= limit
        ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{\"error\":\"Invalid result\"}";
    done(context, result.UTF8String);
}

void areal_browser_command(const char *raw, void *context, Completion done) {
    if (@available(macOS 14, *)) {
        @autoreleasepool {
            NSDictionary *request = decode(raw);
            dispatch_async(dispatch_get_main_queue(), ^{
                NSString *token = request[@"slotToken"];
                NSString *key = request[@"requestId"];
                ARealBrowserSlot *slot = slots[token];
                if (!slot || ![slot.generation isEqual:request[@"expectedViewGen"]] || slot.pending[key]) {
                    finish(context, done, failure(@"SLOT_UNAVAILABLE"));
                    return;
                }
                __weak ARealBrowserSlot *weak = slot;
                __block BOOL completed = NO;
                Reply reply = ^(NSDictionary *response) {
                    if (completed) return;
                    completed = YES;
                    [weak.pending removeObjectForKey:key];
                    finish(context, done, response);
                };
                ARealPendingReply *pendingEntry = [ARealPendingReply new];
                pendingEntry.reply = reply;
                pendingEntry.tracksWritten = [request[@"op"] isEqual:@"importChromeCookies"];
                slot.pending[key] = pendingEntry;
                [slot execute:request reply:reply];
                if (!completed) {
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,
                        [request[@"timeoutMs"] longLongValue] * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
                            if (!completed && slot.agentReply == reply) [slot abortAgent];
                            reply(terminalFailure(@"TIMEOUT", pendingEntry));
                        });
                }
            });
        }
    } else done(context, "{\"error\":\"UNSUPPORTED_PLATFORM\"}");
}
