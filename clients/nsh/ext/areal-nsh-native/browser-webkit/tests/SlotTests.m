// Run as a standalone AppKit executable, never in a Rust test worker thread.
// clang -fobjc-arc -fblocks -framework AppKit -framework WebKit -framework Security -lsqlite3 tests/SlotTests.m -o "$out"
#import <Foundation/Foundation.h>
// The standalone test must never open or clear the real shared Browser profile.
static NSUUID *testStoreID;
#define AREAL_SLOT_TEST_STORE testStoreID
#import "../src/CookieImport.m"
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

static NSData *syntheticEncryptV10(NSString *secret, NSString *value, NSString *hostKey, NSInteger schemaVersion) {
    uint8_t key[kAES128KeyLength];
    const char *pass = secret.UTF8String;
    static const uint8_t kSalt[] = "saltysalt";
    int pbkdf = CCKeyDerivationPBKDF(kCCPBKDF2, pass, strlen(pass), kSalt, 9, kCCPRFHmacAlgSHA1, 1003, key, sizeof(key));
    assert(pbkdf == kCCSuccess);

    NSMutableData *plain = [NSMutableData data];
    if (schemaVersion >= 24) {
        uint8_t digest[CC_SHA256_DIGEST_LENGTH];
        const char *h = hostKey.UTF8String;
        CC_SHA256(h, (CC_LONG)strlen(h), digest);
        [plain appendBytes:digest length:sizeof(digest)];
    }
    NSData *valData = [value dataUsingEncoding:NSUTF8StringEncoding];
    [plain appendData:valData];

    uint8_t iv[kCCBlockSizeAES128];
    memset(iv, 0x20, sizeof(iv));
    size_t outCap = plain.length + kCCBlockSizeAES128;
    uint8_t *outBuf = calloc(1, outCap);
    size_t outLen = 0;
    CCCryptorStatus st = CCCrypt(kCCEncrypt, kCCAlgorithmAES, kCCOptionPKCS7Padding,
                                 key, sizeof(key), iv, plain.bytes, plain.length, outBuf, outCap, &outLen);
    assert(st == kCCSuccess);

    NSMutableData *blob = [NSMutableData dataWithBytes:"v10" length:3];
    [blob appendBytes:outBuf length:outLen];
    free(outBuf);
    memset_s(key, sizeof(key), 0, sizeof(key));
    return blob;
}

static void execSql(sqlite3 *db, const char *sql) {
    char *err = NULL;
    int rc = sqlite3_exec(db, sql, NULL, NULL, &err);
    if (rc != SQLITE_OK) {
        fprintf(stderr, "SQL error (%d): %s\n", rc, err ?: "unknown");
        if (err) sqlite3_free(err);
        assert(rc == SQLITE_OK);
    }
}

static void insertSyntheticCookie(
    sqlite3 *db,
    NSString *hostKey,
    NSString *name,
    NSString *path,
    int64_t expiresUtc,
    int hasExpires,
    int isSecure,
    int isHttpOnly,
    int sameSite,
    NSString *plainValue,
    NSData *encryptedValue,
    NSString *topFrameSiteKey) {
    const char *sql =
        "INSERT INTO cookies (host_key, name, path, expires_utc, has_expires, is_secure, is_httponly, samesite, value, encrypted_value, top_frame_site_key) "
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11);";
    sqlite3_stmt *stmt = NULL;
    assert(sqlite3_prepare_v2(db, sql, -1, &stmt, NULL) == SQLITE_OK);
    sqlite3_bind_text(stmt, 1, hostKey.UTF8String, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 2, name.UTF8String, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 3, path.UTF8String, -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(stmt, 4, expiresUtc);
    sqlite3_bind_int(stmt, 5, hasExpires);
    sqlite3_bind_int(stmt, 6, isSecure);
    sqlite3_bind_int(stmt, 7, isHttpOnly);
    sqlite3_bind_int(stmt, 8, sameSite);
    sqlite3_bind_text(stmt, 9, plainValue.UTF8String, -1, SQLITE_TRANSIENT);
    sqlite3_bind_blob(stmt, 10, encryptedValue.bytes, (int)encryptedValue.length, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 11, topFrameSiteKey.UTF8String, -1, SQLITE_TRANSIENT);
    assert(sqlite3_step(stmt) == SQLITE_DONE);
    sqlite3_finalize(stmt);
}

static NSString *createSyntheticCookiesDb(NSString *dir, NSString *filename, NSInteger schemaVersion, BOOL walMode, NSString *secret) {
    NSString *path = [dir stringByAppendingPathComponent:filename];
    sqlite3 *db = NULL;
    assert(sqlite3_open(path.fileSystemRepresentation, &db) == SQLITE_OK);
    execSql(db, walMode ? "PRAGMA journal_mode=WAL;" : "PRAGMA journal_mode=DELETE;");
    execSql(db, "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);");
    execSql(db, "CREATE TABLE cookies ("
                "host_key TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, "
                "expires_utc INTEGER NOT NULL, has_expires INTEGER NOT NULL, "
                "is_secure INTEGER NOT NULL, is_httponly INTEGER NOT NULL, "
                "samesite INTEGER NOT NULL, value TEXT NOT NULL, "
                "encrypted_value BLOB NOT NULL, top_frame_site_key TEXT NOT NULL DEFAULT '');");
    NSString *verSql = [NSString stringWithFormat:@"INSERT INTO meta (key, value) VALUES ('version', '%ld');", (long)schemaVersion];
    execSql(db, verSql.UTF8String);

    int64_t futureMicros = (int64_t)((NSDate.date.timeIntervalSince1970 + 7200.0) * 1000000.0) + kChromeEpochOffsetMicros;
    int64_t pastMicros = (int64_t)((NSDate.date.timeIntervalSince1970 - 3600.0) * 1000000.0) + kChromeEpochOffsetMicros;

    // 1. example.com host-only session cookie (Secure, HttpOnly, Strict)
    insertSyntheticCookie(db, @"example.com", @"sid_host", @"/auth", 0, 0, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-host-only", @"example.com", schemaVersion), @"");
    // 2. .example.com domain persistent cookie (Lax, future expiry)
    insertSyntheticCookie(db, @".example.com", @"pref_dom", @"/app", futureMicros, 1, 0, 0, 1, @"",
        syntheticEncryptV10(secret, @"val-domain", @".example.com", schemaVersion), @"");
    // 3. sub.example.com cookie (Secure, SameSite=None -> nil sameSitePolicy)
    insertSyntheticCookie(db, @"sub.example.com", @"sub_none", @"/", futureMicros, 1, 1, 0, 0, @"",
        syntheticEncryptV10(secret, @"val-sub", @"sub.example.com", schemaVersion), @"");
    // 4. Partitioned cookie (non-empty top_frame_site_key -> MUST be skipped)
    insertSyntheticCookie(db, @".example.com", @"chips_part", @"/", futureMicros, 1, 1, 1, 1, @"",
        syntheticEncryptV10(secret, @"val-partitioned", @".example.com", schemaVersion), @"https://embedder.invalid");
    // 5. Expired cookie -> MUST be skipped
    insertSyntheticCookie(db, @".example.com", @"old_exp", @"/", pastMicros, 1, 0, 0, 1, @"",
        syntheticEncryptV10(secret, @"val-expired", @".example.com", schemaVersion), @"");
    // 6. Unrelated domains -> MUST never be read/written
    insertSyntheticCookie(db, @"other.com", @"other_c", @"/", futureMicros, 1, 1, 1, 1, @"",
        syntheticEncryptV10(secret, @"val-other", @"other.com", schemaVersion), @"");
    insertSyntheticCookie(db, @"evil-example.com", @"evil_c", @"/", futureMicros, 1, 1, 1, 1, @"",
        syntheticEncryptV10(secret, @"val-evil", @"evil-example.com", schemaVersion), @"");
    insertSyntheticCookie(db, @".com", @"tld_c", @"/", futureMicros, 1, 0, 0, 1, @"",
        syntheticEncryptV10(secret, @"val-tld", @".com", schemaVersion), @"");
    // 7. IDNA Punycode domain (bücher.example -> xn--bcher-kva.example)
    insertSyntheticCookie(db, @".xn--bcher-kva.example", @"idna_c", @"/", futureMicros, 1, 1, 1, 1, @"",
        syntheticEncryptV10(secret, @"val-idna", @".xn--bcher-kva.example", schemaVersion), @"");
    // 8. localhost exact-host vs subdomains / IPv4
    insertSyntheticCookie(db, @"localhost", @"local_exact", @"/", futureMicros, 1, 0, 1, 1, @"",
        syntheticEncryptV10(secret, @"val-localhost", @"localhost", schemaVersion), @"");
    insertSyntheticCookie(db, @".localhost", @"local_dot", @"/", futureMicros, 1, 0, 0, 1, @"",
        syntheticEncryptV10(secret, @"val-dot-local", @".localhost", schemaVersion), @"");
    insertSyntheticCookie(db, @"sub.localhost", @"local_sub", @"/", futureMicros, 1, 0, 0, 1, @"",
        syntheticEncryptV10(secret, @"val-sub-local", @"sub.localhost", schemaVersion), @"");
    insertSyntheticCookie(db, @"127.0.0.1", @"ip_exact", @"/", futureMicros, 1, 0, 0, 1, @"",
        syntheticEncryptV10(secret, @"val-ip", @"127.0.0.1", schemaVersion), @"");
    // 9. Multi-tenant public suffix isolation (alice.github.io vs bob.github.io vs .github.io)
    insertSyntheticCookie(db, @"alice.github.io", @"alice_c", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-alice", @"alice.github.io", schemaVersion), @"");
    insertSyntheticCookie(db, @"bob.github.io", @"bob_c", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bob", @"bob.github.io", schemaVersion), @"");
    insertSyntheticCookie(db, @".github.io", @"psl_c", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-psl", @".github.io", schemaVersion), @"");
    // 10. Full Mozilla PSL fixtures: co.ke, wildcard *.sch.uk, private s3.us-west-2.amazonaws.com
    //     and parent ordinary domain amazonaws.com.
    insertSyntheticCookie(db, @"alice.co.ke", @"alice_ke", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-alice-ke", @"alice.co.ke", schemaVersion), @"");
    insertSyntheticCookie(db, @"bob.co.ke", @"bob_ke", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bob-ke", @"bob.co.ke", schemaVersion), @"");
    insertSyntheticCookie(db, @".co.ke", @"bare_ke", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bare-ke", @".co.ke", schemaVersion), @"");
    insertSyntheticCookie(db, @"a.leeds.sch.uk", @"a_sch", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-a-sch", @"a.leeds.sch.uk", schemaVersion), @"");
    insertSyntheticCookie(db, @"b.leeds.sch.uk", @"b_sch", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-b-sch", @"b.leeds.sch.uk", schemaVersion), @"");
    insertSyntheticCookie(db, @".leeds.sch.uk", @"bare_sch", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bare-sch", @".leeds.sch.uk", schemaVersion), @"");
    insertSyntheticCookie(db, @"a.s3.us-west-2.amazonaws.com", @"a_s3", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-a-s3", @"a.s3.us-west-2.amazonaws.com", schemaVersion), @"");
    insertSyntheticCookie(db, @"b.s3.us-west-2.amazonaws.com", @"b_s3", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-b-s3", @"b.s3.us-west-2.amazonaws.com", schemaVersion), @"");
    insertSyntheticCookie(db, @".s3.us-west-2.amazonaws.com", @"bare_s3", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bare-s3", @".s3.us-west-2.amazonaws.com", schemaVersion), @"");
    insertSyntheticCookie(db, @".amazonaws.com", @"aws_parent", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-aws-parent", @".amazonaws.com", schemaVersion), @"");
    // 11. PRIVATE Mozilla PSL fixtures: hf.space, wildcard *.run.app, gitbook.io, webflow.io.
    insertSyntheticCookie(db, @"alice.hf.space", @"alice_hf", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-alice-hf", @"alice.hf.space", schemaVersion), @"");
    insertSyntheticCookie(db, @"bob.hf.space", @"bob_hf", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bob-hf", @"bob.hf.space", schemaVersion), @"");
    insertSyntheticCookie(db, @".hf.space", @"bare_hf", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bare-hf", @".hf.space", schemaVersion), @"");
    insertSyntheticCookie(db, @"svc-a.us-central1.run.app", @"svca_run_host", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-svca-run-host", @"svc-a.us-central1.run.app", schemaVersion), @"");
    insertSyntheticCookie(db, @".svc-a.us-central1.run.app", @"svca_run_dom", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-svca-run-dom", @".svc-a.us-central1.run.app", schemaVersion), @"");
    insertSyntheticCookie(db, @"svc-b.us-central1.run.app", @"svcb_run", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-svcb-run", @"svc-b.us-central1.run.app", schemaVersion), @"");
    insertSyntheticCookie(db, @".us-central1.run.app", @"parent_run", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-parent-run", @".us-central1.run.app", schemaVersion), @"");
    insertSyntheticCookie(db, @".run.app", @"bare_run", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bare-run", @".run.app", schemaVersion), @"");
    insertSyntheticCookie(db, @"docs1.gitbook.io", @"docs1_gb", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-docs1-gb", @"docs1.gitbook.io", schemaVersion), @"");
    insertSyntheticCookie(db, @"docs2.gitbook.io", @"docs2_gb", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-docs2-gb", @"docs2.gitbook.io", schemaVersion), @"");
    insertSyntheticCookie(db, @".gitbook.io", @"bare_gb", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bare-gb", @".gitbook.io", schemaVersion), @"");
    insertSyntheticCookie(db, @"site1.webflow.io", @"site1_wf", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-site1-wf", @"site1.webflow.io", schemaVersion), @"");
    insertSyntheticCookie(db, @"site2.webflow.io", @"site2_wf", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-site2-wf", @"site2.webflow.io", schemaVersion), @"");
    insertSyntheticCookie(db, @".webflow.io", @"bare_wf", @"/", futureMicros, 1, 1, 1, 2, @"",
        syntheticEncryptV10(secret, @"val-bare-wf", @".webflow.io", schemaVersion), @"");

    if (schemaVersion >= 24) {
        // Tampered host digest row for example.com -> MUST fail cleanly without aborting valid rows.
        insertSyntheticCookie(db, @"example.com", @"bad_digest", @"/", futureMicros, 1, 1, 1, 1, @"",
            syntheticEncryptV10(secret, @"val-bad", @"wrong.example.com", schemaVersion), @"");
    }

    sqlite3_close(db);
    return path;
}

API_AVAILABLE(macos(14.0))
static void loadSyntheticOrigin(ARealBrowserSlot *slot, NSString *urlString) {
    NSURL *base = [NSURL URLWithString:urlString];
    assert(base);
    NSUInteger prevEpoch = slot.docEpoch;
    [slot.web loadHTMLString:@"<!doctype html><title>fixture</title>" baseURL:base];
    waitFor(^BOOL {
        return !slot.web.loading && slot.docEpoch > prevEpoch &&
               [slot.web.URL.host.lowercaseString isEqual:base.host.lowercaseString];
    });
}

API_AVAILABLE(macos(14.0))
static NSDictionary *runImportWithExpected(ARealBrowserSlot *slot, NSUInteger expectedEpoch, NSString *expectedOrigin) {
    __block NSDictionary *result = nil;
    [slot execute:@{
        @"op":@"importChromeCookies",
        @"expectedDocEpoch":@(expectedEpoch),
        @"expectedOrigin":expectedOrigin ?: @""
    } reply:^(NSDictionary *reply) { result = reply; }];
    waitFor(^BOOL { return result != nil; });
    return result;
}

API_AVAILABLE(macos(14.0))
static NSDictionary *runImport(ARealBrowserSlot *slot) {
    return runImportWithExpected(slot, slot.docEpoch, slot.origin);
}

typedef struct {
    int calls;
    NSDictionary *__strong reply;
} FfiTestBox;

static void testFfiCompletion(void *ctx, const char *raw) {
    FfiTestBox *box = (FfiTestBox *)ctx;
    box->calls++;
    box->reply = decode(raw);
}

API_AVAILABLE(macos(14.0))
static void dispatchFfiCommand(NSDictionary *request, FfiTestBox *box) {
    NSData *json = [NSJSONSerialization dataWithJSONObject:request options:0 error:nil];
    NSString *raw = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    areal_browser_command(raw.UTF8String, box, testFfiCompletion);
}

API_AVAILABLE(macos(14.0))
static void testChromeCookieMigration(ARealBrowserSlot *privateSlot) {
    // 1. Unit checks for IDNA Punycode & complete Mozilla Public Suffix List
    //    (ICANN + PRIVATE exact, wildcard "*.", and exception "!" rules).
    assert([arealCookieImportEncodePunycodeLabel(@"bücher") isEqual:@"xn--bcher-kva"]);
    assert(arealResolveCookieScope(@"com") == nil);
    assert(arealResolveCookieScope(@"co.uk") == nil);
    assert(arealResolveCookieScope(@"co.ke") == nil);
    assert(arealResolveCookieScope(@"sch.uk") == nil);
    assert(arealResolveCookieScope(@"leeds.sch.uk") == nil);
    assert(arealResolveCookieScope(@"s3.us-west-2.amazonaws.com") == nil);
    assert(arealResolveCookieScope(@"github.io") == nil);
    assert(arealResolveCookieScope(@"vercel.app") == nil);
    assert(arealResolveCookieScope(@"pages.dev") == nil);
    assert(arealResolveCookieScope(@"netlify.app") == nil);
    assert(arealResolveCookieScope(@"hf.space") == nil);
    assert(arealResolveCookieScope(@"run.app") == nil);
    assert(arealResolveCookieScope(@"us-central1.run.app") == nil);
    assert(arealResolveCookieScope(@"gitbook.io") == nil);
    assert(arealResolveCookieScope(@"webflow.io") == nil);
    assert(arealResolveCookieScope(@"s3.amazonaws.com") == nil);
    assert(arealResolveCookieScope(@"test.kobe.jp") == nil);
    assert(arealResolveCookieScope(@"test.kawasaki.jp") == nil);
    assert(arealResolveCookieScope(@"test.ck") == nil);

    AREALCookieScope *bbc = arealResolveCookieScope(@"shop.bbc.co.uk");
    assert(bbc && !bbc.exactHostOnly && [bbc.registrableDomain isEqual:@"bbc.co.uk"]);
    AREALCookieScope *aliceKe = arealResolveCookieScope(@"alice.co.ke");
    assert(aliceKe && !aliceKe.exactHostOnly && [aliceKe.registrableDomain isEqual:@"alice.co.ke"]);
    AREALCookieScope *aSch = arealResolveCookieScope(@"a.leeds.sch.uk");
    assert(aSch && !aSch.exactHostOnly && [aSch.registrableDomain isEqual:@"a.leeds.sch.uk"]);
    AREALCookieScope *aS3 = arealResolveCookieScope(@"a.s3.us-west-2.amazonaws.com");
    assert(aS3 && !aS3.exactHostOnly && [aS3.registrableDomain isEqual:@"a.s3.us-west-2.amazonaws.com"]);
    AREALCookieScope *kobeCity = arealResolveCookieScope(@"sub.city.kobe.jp");
    assert(kobeCity && !kobeCity.exactHostOnly && [kobeCity.registrableDomain isEqual:@"city.kobe.jp"]);
    AREALCookieScope *kawasakiCity = arealResolveCookieScope(@"sub.city.kawasaki.jp");
    assert(kawasakiCity && !kawasakiCity.exactHostOnly && [kawasakiCity.registrableDomain isEqual:@"city.kawasaki.jp"]);
    AREALCookieScope *wwwCk = arealResolveCookieScope(@"www.ck");
    assert(wwwCk && !wwwCk.exactHostOnly && [wwwCk.registrableDomain isEqual:@"www.ck"]);
    AREALCookieScope *alice = arealResolveCookieScope(@"alice.github.io");
    assert(alice && !alice.exactHostOnly && [alice.registrableDomain isEqual:@"alice.github.io"]);
    AREALCookieScope *aliceHf = arealResolveCookieScope(@"alice.hf.space");
    assert(aliceHf && !aliceHf.exactHostOnly && [aliceHf.registrableDomain isEqual:@"alice.hf.space"]);
    AREALCookieScope *svcARun = arealResolveCookieScope(@"svc-a.us-central1.run.app");
    assert(svcARun && !svcARun.exactHostOnly && [svcARun.registrableDomain isEqual:@"svc-a.us-central1.run.app"]);
    AREALCookieScope *docs1Gb = arealResolveCookieScope(@"docs1.gitbook.io");
    assert(docs1Gb && !docs1Gb.exactHostOnly && [docs1Gb.registrableDomain isEqual:@"docs1.gitbook.io"]);
    AREALCookieScope *site1Wf = arealResolveCookieScope(@"site1.webflow.io");
    assert(site1Wf && !site1Wf.exactHostOnly && [site1Wf.registrableDomain isEqual:@"site1.webflow.io"]);
    AREALCookieScope *idna = arealResolveCookieScope(@"bücher.example");
    assert(idna && !idna.exactHostOnly && [idna.registrableDomain isEqual:@"xn--bcher-kva.example"]);
    AREALCookieScope *loc = arealResolveCookieScope(@"localhost");
    assert(loc && loc.exactHostOnly && [loc.registrableDomain isEqual:@"localhost"]);
    AREALCookieScope *v4 = arealResolveCookieScope(@"127.0.0.1");
    assert(v4 && v4.exactHostOnly && [v4.registrableDomain isEqual:@"127.0.0.1"]);
    AREALCookieScope *v6 = arealResolveCookieScope(@"[::1]");
    assert(v6 && v6.exactHostOnly && v6.isIPv6 && [v6.registrableDomain isEqual:@"::1"]);

    // Prepare isolated synthetic temp workspace and isolated WebKit store UUID.
    NSString *fixtureDir = [NSTemporaryDirectory() stringByAppendingPathComponent:
        [@"areal-cookie-test-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    assert([NSFileManager.defaultManager createDirectoryAtPath:fixtureDir withIntermediateDirectories:YES attributes:nil error:nil]);
    NSString *secret = @"synthetic-test-safe-storage-secret";
    NSData *secretData = [secret dataUsingEncoding:NSUTF8StringEncoding];
    AREALTestSecretProvider okSecret = ^OSStatus(NSData **outSecret) {
        *outSecret = secretData;
        return errSecSuccess;
    };

    testStoreID = NSUUID.UUID;
    __weak WKWebsiteDataStore *profile;
    @autoreleasepool {
        NSDictionary *cfg = @{@"slotToken":@"areal.browser.slot.import", @"viewGen":@1,
                              @"inspectable":@NO, @"storePolicy":@"persistent_shared"};
        NSData *json = [NSJSONSerialization dataWithJSONObject:cfg options:0 error:nil];
        NSString *raw = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
        assert(areal_browser_register(raw.UTF8String) == 1);
        WKWebView *view = [ARealBrowserSlot mountSlot:@"areal.browser.slot.import"];
        assert(view);
        ARealBrowserSlot *slot = slots[@"areal.browser.slot.import"];
        profile = view.configuration.websiteDataStore;
        waitFor(^BOOL { return slot.ready; });

        // 2. Schema 23 (no 32-byte host digest) + rollback-journal DB (absent -wal) + 0700/0600 staging check.
        NSString *db23 = createSyntheticCookiesDb(fixtureDir, @"cookies-v23.sqlite", 23, NO, secret);
        assert(![NSFileManager.defaultManager fileExistsAtPath:[db23 stringByAppendingString:@"-wal"]]);
        __block NSString *observedStageDir = nil;
        __block mode_t observedDirMode = 0;
        __block mode_t observedFileMode = 0;
        arealCookieImportSetTestHooks(db23, okSecret, ^(NSString *dirPath, NSString *stagedDbPath) {
            observedStageDir = [dirPath copy];
            struct stat stDir, stFile;
            assert(stat(dirPath.fileSystemRepresentation, &stDir) == 0);
            assert(stat(stagedDbPath.fileSystemRepresentation, &stFile) == 0);
            observedDirMode = stDir.st_mode & 0777;
            observedFileMode = stFile.st_mode & 0777;
        }, nil, 1500);

        loadSyntheticOrigin(slot, @"https://app.example.com/dashboard");
        NSDictionary *res23 = runImport(slot);
        assert([res23[@"status"] isEqual:@"ok"]);
        assert([res23[@"written"] unsignedIntegerValue] == 3);
        assert([res23[@"skipped"] unsignedIntegerValue] == 2); // partitioned + expired
        assert([res23[@"failed"] unsignedIntegerValue] == 0);
        // Response contains strictly status/written/skipped/failed (zero cookie secrets).
        NSSet *expectedKeys = [NSSet setWithArray:@[@"status", @"written", @"skipped", @"failed"]];
        assert([[NSSet setWithArray:res23.allKeys] isEqual:expectedKeys]);
        assert(observedDirMode == 0700 && observedFileMode == 0600);
        assert(observedStageDir && ![NSFileManager.defaultManager fileExistsAtPath:observedStageDir]);

        NSArray<NSHTTPCookie *> *stored23 = cookies(view);
        assert(stored23.count == 3);
        assert(cookies(privateSlot.web).count == 0);
        for (NSHTTPCookie *c in stored23) {
            if ([c.name isEqual:@"sid_host"]) {
                assert([c.domain isEqual:@"example.com"]); // hostOnly: no leading dot
                assert([c.path isEqual:@"/auth"] && [c.value isEqual:@"val-host-only"]);
                assert(c.secure && c.HTTPOnly && c.sessionOnly && !c.expiresDate);
                assert([c.sameSitePolicy isEqual:NSHTTPCookieSameSiteStrict]);
            } else if ([c.name isEqual:@"pref_dom"]) {
                assert([c.domain isEqual:@".example.com"]); // domain cookie: leading dot
                assert([c.path isEqual:@"/app"] && [c.value isEqual:@"val-domain"]);
                assert(!c.secure && !c.HTTPOnly && !c.sessionOnly && c.expiresDate);
                assert(fabs(c.expiresDate.timeIntervalSinceNow - 7200) < 60);
                assert([c.sameSitePolicy isEqual:NSHTTPCookieSameSiteLax]);
            } else if ([c.name isEqual:@"sub_none"]) {
                assert([c.domain isEqual:@"sub.example.com"]);
                assert([c.value isEqual:@"val-sub"] && c.secure && !c.sameSitePolicy);
            } else {
                assert(NO && "Unexpected cookie imported");
            }
        }
        assert(!clearAll(slot)[@"error"] && cookies(view).count == 0);

        // 3. Schema 24 (32-byte SHA-256 host-digest prefix + tampered digest rejection) with concurrent WAL writer + checkpoint.
        NSString *db24 = createSyntheticCookiesDb(fixtureDir, @"cookies-v24-wal.sqlite", 24, YES, secret);
        __block BOOL stopWriter = NO;
        dispatch_semaphore_t writerDone = dispatch_semaphore_create(0);
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            sqlite3 *wdb = NULL;
            if (sqlite3_open(db24.fileSystemRepresentation, &wdb) == SQLITE_OK) {
                sqlite3_busy_timeout(wdb, 500);
                for (int i = 0; !stopWriter && i < 60; i++) {
                    NSString *ins = [NSString stringWithFormat:
                        @"INSERT INTO cookies (host_key,name,path,expires_utc,has_expires,is_secure,is_httponly,samesite,value,encrypted_value,top_frame_site_key) "
                        @"VALUES ('noise.invalid','n%d','/',0,0,0,0,1,'x',X'','');", i];
                    sqlite3_exec(wdb, ins.UTF8String, NULL, NULL, NULL);
                    if (i % 10 == 0) {
                        sqlite3_exec(wdb, "PRAGMA wal_checkpoint(PASSIVE);", NULL, NULL, NULL);
                    }
                    usleep(1000);
                }
                sqlite3_close(wdb);
            }
            dispatch_semaphore_signal(writerDone);
        });
        arealCookieImportSetTestHooks(db24, okSecret, nil, nil, 1500);
        NSDictionary *res24 = runImport(slot);
        stopWriter = YES;
        dispatch_semaphore_wait(writerDone, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
        if (![res24[@"status"] isEqual:@"ok"]) {
            fprintf(stderr, "res24 unexpected: %s\n", res24.description.UTF8String);
        }
        assert([res24[@"status"] isEqual:@"ok"]);
        assert([res24[@"written"] unsignedIntegerValue] == 3);
        assert([res24[@"skipped"] unsignedIntegerValue] == 2);
        assert([res24[@"failed"] unsignedIntegerValue] == 1); // tampered host-digest row rejected
        assert(cookies(view).count == 3);
        assert(!clearAll(slot)[@"error"]);

        // 4. IDNA Punycode domain match (bücher.example -> xn--bcher-kva.example).
        loadSyntheticOrigin(slot, @"https://xn--bcher-kva.example/");
        NSDictionary *resIdna = runImport(slot);
        assert([resIdna[@"status"] isEqual:@"ok"] && [resIdna[@"written"] unsignedIntegerValue] == 1);
        NSArray<NSHTTPCookie *> *idnaCookies = cookies(view);
        assert(idnaCookies.count == 1 && [idnaCookies.firstObject.name isEqual:@"idna_c"] &&
               [idnaCookies.firstObject.value isEqual:@"val-idna"]);
        assert(!clearAll(slot)[@"error"]);

        // 5. localhost exact-host match (never .localhost, sub.localhost, or 127.0.0.1).
        loadSyntheticOrigin(slot, @"http://localhost:5173/");
        NSDictionary *resLocal = runImport(slot);
        assert([resLocal[@"status"] isEqual:@"ok"] && [resLocal[@"written"] unsignedIntegerValue] == 1);
        NSArray<NSHTTPCookie *> *localCookies = cookies(view);
        assert(localCookies.count == 1 && [localCookies.firstObject.name isEqual:@"local_exact"] &&
               [localCookies.firstObject.domain isEqual:@"localhost"]);
        assert(!clearAll(slot)[@"error"]);

        // 6. Public suffix rejection (co.uk, co.ke, leeds.sch.uk, s3.us-west-2.amazonaws.com, github.io, vercel.app)
        //    & multi-tenant sibling isolation with real shared WKHTTPCookieStore readback.
        __block int keychainCalls = 0;
        AREALTestSecretProvider countingSecret = ^OSStatus(NSData **outSecret) {
            keychainCalls++;
            *outSecret = secretData;
            return errSecSuccess;
        };
        arealCookieImportSetTestHooks(db24, countingSecret, nil, nil, 1500);
        for (NSString *barePsl in @[
            @"https://co.uk/", @"https://co.ke/", @"https://leeds.sch.uk/",
            @"https://s3.us-west-2.amazonaws.com/", @"https://github.io/", @"https://vercel.app/",
            @"https://hf.space/", @"https://us-central1.run.app/", @"https://gitbook.io/", @"https://webflow.io/"
        ]) {
            loadSyntheticOrigin(slot, barePsl);
            NSDictionary *pslRes = runImport(slot);
            assert([pslRes[@"status"] isEqual:@"unsupported"] && [pslRes[@"written"] unsignedIntegerValue] == 0);
        }
        assert(keychainCalls == 0);
        assert(cookies(view).count == 0);

        // Multi-tenant sibling isolation (ICANN + PRIVATE exact rules) with shared WKHTTPCookieStore readback.
        NSArray<NSArray<NSString *> *> *pslCases = @[
            @[@"https://alice.github.io/", @"alice_c"],
            @[@"https://alice.co.ke/", @"alice_ke"],
            @[@"https://a.leeds.sch.uk/", @"a_sch"],
            @[@"https://a.s3.us-west-2.amazonaws.com/", @"a_s3"],
            @[@"https://console.amazonaws.com/", @"aws_parent"],
            @[@"https://alice.hf.space/", @"alice_hf"],
            @[@"https://docs1.gitbook.io/", @"docs1_gb"],
            @[@"https://site1.webflow.io/", @"site1_wf"],
        ];
        for (NSArray<NSString *> *tc in pslCases) {
            loadSyntheticOrigin(slot, tc[0]);
            NSDictionary *res = runImport(slot);
            assert([res[@"status"] isEqual:@"ok"] && [res[@"written"] unsignedIntegerValue] == 1);
            NSArray<NSHTTPCookie *> *stored = cookies(view);
            assert(stored.count == 1 && [stored.firstObject.name isEqual:tc[1]]);
            assert(!clearAll(slot)[@"error"] && cookies(view).count == 0);
        }

        // Wildcard PRIVATE suffix (*.run.app): svc-a.us-central1.run.app imports both host-only
        // and domain cookies for svc-a.us-central1.run.app while rejecting sibling svc-b and parent .us-central1.run.app.
        loadSyntheticOrigin(slot, @"https://svc-a.us-central1.run.app/");
        NSDictionary *runRes = runImport(slot);
        assert([runRes[@"status"] isEqual:@"ok"] && [runRes[@"written"] unsignedIntegerValue] == 2);
        NSArray<NSHTTPCookie *> *runStored = cookies(view);
        assert(runStored.count == 2);
        NSMutableSet<NSString *> *runNames = [NSMutableSet set];
        for (NSHTTPCookie *c in runStored) [runNames addObject:c.name];
        assert([runNames isEqual:([NSSet setWithArray:@[@"svca_run_host", @"svca_run_dom"]])]);
        assert(!clearAll(slot)[@"error"] && cookies(view).count == 0);

        // 7. Injected Keychain denial (errSecUserCanceled & errSecAuthFailed -> 0 writes).
        loadSyntheticOrigin(slot, @"https://app.example.com/");
        for (NSNumber *errCode in @[@(errSecUserCanceled), @(errSecAuthFailed)]) {
            arealCookieImportSetTestHooks(db24, ^OSStatus(NSData **outSecret) {
                *outSecret = nil;
                return (OSStatus)errCode.intValue;
            }, nil, nil, 1500);
            NSDictionary *denied = runImport(slot);
            assert([denied[@"status"] isEqual:@"denied"] && [denied[@"written"] unsignedIntegerValue] == 0);
            assert(cookies(view).count == 0);
        }

        // 8. Mid-import docEpoch navigation cancellation (0 writes).
        arealCookieImportSetTestHooks(db24, okSecret, nil, ^{
            dispatch_sync(dispatch_get_main_queue(), ^{
                [slot invalidateDocument];
            });
        }, 1500);
        NSDictionary *cancelled = runImport(slot);
        assert([cancelled[@"status"] isEqual:@"cancelled"] && [cancelled[@"written"] unsignedIntegerValue] == 0);
        assert(cookies(view).count == 0);

        // 9. Locked DB -> status "busy" (0 writes) & Corrupt DB -> status "unsupported" (0 writes).
        NSString *lockedPath = createSyntheticCookiesDb(fixtureDir, @"locked.sqlite", 24, NO, secret);
        sqlite3 *locker = NULL;
        assert(sqlite3_open(lockedPath.fileSystemRepresentation, &locker) == SQLITE_OK);
        execSql(locker, "BEGIN EXCLUSIVE;");
        observedStageDir = nil;
        arealCookieImportSetTestHooks(lockedPath, okSecret, ^(NSString *dirPath, NSString *stagedDbPath) {
            (void)stagedDbPath;
            observedStageDir = [dirPath copy];
        }, nil, 200);
        NSDictionary *busyRes = runImport(slot);
        execSql(locker, "ROLLBACK;");
        sqlite3_close(locker);
        assert([busyRes[@"status"] isEqual:@"busy"] && [busyRes[@"written"] unsignedIntegerValue] == 0);
        assert(observedStageDir && ![NSFileManager.defaultManager fileExistsAtPath:observedStageDir]);

        NSString *corruptPath = [fixtureDir stringByAppendingPathComponent:@"corrupt.sqlite"];
        assert([@"not a sqlite database" writeToFile:corruptPath atomically:YES encoding:NSUTF8StringEncoding error:nil]);
        observedStageDir = nil;
        arealCookieImportSetTestHooks(corruptPath, okSecret, ^(NSString *dirPath, NSString *stagedDbPath) {
            (void)stagedDbPath;
            observedStageDir = [dirPath copy];
        }, nil, 500);
        NSDictionary *corruptRes = runImport(slot);
        assert([corruptRes[@"status"] isEqual:@"unsupported"] && [corruptRes[@"written"] unsignedIntegerValue] == 0);
        assert(observedStageDir && ![NSFileManager.defaultManager fileExistsAtPath:observedStageDir]);

        // 10. Private/ephemeral slot rejection + P1-2 gated clearSiteData invalidation
        //     (both all-site clear and matching-domain clear while provider is paused).
        keychainCalls = 0;
        arealCookieImportSetTestHooks(db24, countingSecret, nil, nil, 1500);
        NSDictionary *privRes = runImport(privateSlot);
        assert([privRes[@"error"] isEqual:@"UNSUPPORTED_OPERATION"] && keychainCalls == 0);

        loadSyntheticOrigin(slot, @"https://app.example.com/");
        for (NSString *clearScope in @[@"all", @"domain"]) {
            dispatch_semaphore_t enteredProvider = dispatch_semaphore_create(0);
            dispatch_semaphore_t releaseProvider = dispatch_semaphore_create(0);
            arealCookieImportSetTestHooks(db24, ^OSStatus(NSData **outSecret) {
                dispatch_semaphore_signal(enteredProvider);
                dispatch_semaphore_wait(releaseProvider, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC));
                *outSecret = secretData;
                return errSecSuccess;
            }, nil, nil, 1500);

            __block NSDictionary *gatedImport = nil;
            [slot execute:@{
                @"op":@"importChromeCookies",
                @"expectedDocEpoch":@(slot.docEpoch),
                @"expectedOrigin":slot.origin
            } reply:^(NSDictionary *r) { gatedImport = r; }];
            assert(dispatch_semaphore_wait(enteredProvider, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) == 0);

            __block NSDictionary *clearRes = nil;
            [slot execute:@{@"op":@"clearSiteData", @"scope":clearScope} reply:^(NSDictionary *r) { clearRes = r; }];
            waitFor(^BOOL { return clearRes != nil; });
            assert(!clearRes[@"error"]);

            dispatch_semaphore_signal(releaseProvider);
            waitFor(^BOOL { return gatedImport != nil; });
            assert([gatedImport[@"status"] isEqual:@"cancelled"]);
            assert([gatedImport[@"written"] unsignedIntegerValue] == 0);
            assert(cookies(view).count == 0);
            assert(cookies(privateSlot.web).count == 0);
        }

        // 11. P1-3: A -> B navigation before native admission (0 provider calls, 0 writes)
        //     and parking the persistent slot while provider is gated (0 writes to shared & private stores).
        keychainCalls = 0;
        arealCookieImportSetTestHooks(db24, countingSecret, nil, nil, 1500);
        loadSyntheticOrigin(slot, @"https://app.example.com/");
        NSUInteger epochA = slot.docEpoch;
        NSString *originA = [slot.origin copy];
        loadSyntheticOrigin(slot, @"https://alice.co.ke/");
        NSDictionary *staleAdmission = runImportWithExpected(slot, epochA, originA);
        assert([staleAdmission[@"status"] isEqual:@"cancelled"]);
        assert([staleAdmission[@"written"] unsignedIntegerValue] == 0);
        assert(keychainCalls == 0);
        assert(cookies(view).count == 0);

        // Parked slot before admission -> cancelled with 0 provider calls.
        [slot park:YES];
        NSDictionary *parkedAdmission = runImport(slot);
        assert([parkedAdmission[@"status"] isEqual:@"cancelled"] && [parkedAdmission[@"written"] unsignedIntegerValue] == 0);
        assert(keychainCalls == 0);
        [slot park:NO];

        // Switching tabs (park:YES, both staying parked and park->unpark round-trip) while provider is gated.
        loadSyntheticOrigin(slot, @"https://app.example.com/");
        for (int unparkBeforeRelease = 0; unparkBeforeRelease <= 1; unparkBeforeRelease++) {
            dispatch_semaphore_t enteredProvider = dispatch_semaphore_create(0);
            dispatch_semaphore_t releaseProvider = dispatch_semaphore_create(0);
            arealCookieImportSetTestHooks(db24, ^OSStatus(NSData **outSecret) {
                dispatch_semaphore_signal(enteredProvider);
                dispatch_semaphore_wait(releaseProvider, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC));
                *outSecret = secretData;
                return errSecSuccess;
            }, nil, nil, 1500);

            __block NSDictionary *parkImport = nil;
            [slot execute:@{
                @"op":@"importChromeCookies",
                @"expectedDocEpoch":@(slot.docEpoch),
                @"expectedOrigin":slot.origin
            } reply:^(NSDictionary *r) { parkImport = r; }];
            assert(dispatch_semaphore_wait(enteredProvider, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) == 0);

            [slot park:YES];
            if (unparkBeforeRelease) [slot park:NO];
            dispatch_semaphore_signal(releaseProvider);
            waitFor(^BOOL { return parkImport != nil; });
            assert([parkImport[@"status"] isEqual:@"cancelled"]);
            assert([parkImport[@"written"] unsignedIntegerValue] == 0);
            assert(cookies(view).count == 0);
            assert(cookies(privateSlot.web).count == 0);
            if (!unparkBeforeRelease) [slot park:NO];
        }

        // 12. P1-4: Mid-batch invalidation after cookie #1 before cookie #2 via real FFI path
        //     (both navigation invalidation and FFI timeoutMs expiration).
        loadSyntheticOrigin(slot, @"https://app.example.com/");
        arealCookieImportSetTestHooks(db24, okSecret, nil, nil, 1500);
        arealCookieImportSetAfterCookieWriteHook(^(NSUInteger idx, void (^proceed)(void)) {
            if (idx == 0) [slot invalidateDocument];
            proceed();
        });
        FfiTestBox navMidBox = {0, nil};
        FfiTestBox *navPtr = &navMidBox;
        dispatchFfiCommand(@{
            @"slotToken":@"areal.browser.slot.import",
            @"expectedViewGen":@1,
            @"requestId":@"p1-4-mid-nav",
            @"timeoutMs":@15000,
            @"op":@"importChromeCookies",
            @"expectedDocEpoch":@(slot.docEpoch),
            @"expectedOrigin":slot.origin
        }, navPtr);
        waitFor(^BOOL { return navPtr->reply != nil; });
        // Pump briefly to ensure no cookie #2/#3 writes or duplicate FFI callbacks occur.
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.15]];
        assert(navPtr->calls == 1);
        assert([navPtr->reply[@"status"] isEqual:@"cancelled"]);
        assert([navPtr->reply[@"written"] unsignedIntegerValue] == 1);
        assert(cookies(view).count == 1);
        assert(!clearAll(slot)[@"error"] && cookies(view).count == 0);

        // Mid-batch FFI timeout after cookie #1 before cookie #2.
        loadSyntheticOrigin(slot, @"https://app.example.com/");
        arealCookieImportSetTestHooks(db24, okSecret, nil, nil, 1500);
        FfiTestBox timeoutMidBox = {0, nil};
        FfiTestBox *timeoutPtr = &timeoutMidBox;
        __block void (^resumeCookie2)(void) = nil;
        arealCookieImportSetAfterCookieWriteHook(^(NSUInteger idx, void (^proceed)(void)) {
            if (idx == 0) {
                resumeCookie2 = [proceed copy];
                return;
            }
            proceed();
        });
        dispatchFfiCommand(@{
            @"slotToken":@"areal.browser.slot.import",
            @"expectedViewGen":@1,
            @"requestId":@"p1-4-mid-timeout",
            @"timeoutMs":@300,
            @"op":@"importChromeCookies",
            @"expectedDocEpoch":@(slot.docEpoch),
            @"expectedOrigin":slot.origin
        }, timeoutPtr);
        // Wait until cookie #1 completed and paused before cookie #2, then let FFI timeoutMs fire.
        waitFor(^BOOL { return resumeCookie2 != nil; });
        assert(timeoutPtr->reply == nil);
        waitFor(^BOOL { return timeoutPtr->reply != nil; });
        // Assert partial-write receipt against WKHTTPCookieStore BEFORE cleanup.
        assert(timeoutPtr->calls == 1);
        assert([timeoutPtr->reply[@"error"] isEqual:@"TIMEOUT"]);
        assert([timeoutPtr->reply[@"written"] unsignedIntegerValue] == 1);
        assert(cookies(view).count == 1);
        // Now release cookie #2 step: it must detect the settled/timed-out request, submit 0 more cookies,
        // release mainStoreQueue exactly once, and never invoke the FFI completion a second time.
        void (^resumeNow)(void) = resumeCookie2;
        resumeCookie2 = nil;
        resumeNow();
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.2]];
        assert(timeoutPtr->calls == 1);
        assert([timeoutPtr->reply[@"error"] isEqual:@"TIMEOUT"]);
        assert([timeoutPtr->reply[@"written"] unsignedIntegerValue] == 1);
        assert(cookies(view).count == 1); // Cookies #2 and #3 were NEVER submitted.
        // Confirm mainStoreQueue was released cleanly and is not wedged.
        assert(!clearAll(slot)[@"error"] && cookies(view).count == 0);

        // Mid-batch slot disposal after cookie #1 before cookie #2: single terminal reply
        // MUST preserve error == "CANCELLED" and written == 1 matching WKHTTPCookieStore readback.
        @autoreleasepool {
            NSDictionary *cfg2 = @{@"slotToken":@"areal.browser.slot.import.dispose", @"viewGen":@1,
                                   @"inspectable":@NO, @"storePolicy":@"persistent_shared"};
            NSData *json2 = [NSJSONSerialization dataWithJSONObject:cfg2 options:0 error:nil];
            NSString *raw2 = [[NSString alloc] initWithData:json2 encoding:NSUTF8StringEncoding];
            assert(areal_browser_register(raw2.UTF8String) == 1);
            WKWebView *view2 = [ARealBrowserSlot mountSlot:@"areal.browser.slot.import.dispose"];
            assert(view2);
            ARealBrowserSlot *slot2 = slots[@"areal.browser.slot.import.dispose"];
            waitFor(^BOOL { return slot2.ready; });
            loadSyntheticOrigin(slot2, @"https://app.example.com/");

            arealCookieImportSetTestHooks(db24, okSecret, nil, nil, 1500);
            FfiTestBox disposeMidBox = {0, nil};
            FfiTestBox *disposePtr = &disposeMidBox;
            __block void (^resumeDisposeCookie2)(void) = nil;
            arealCookieImportSetAfterCookieWriteHook(^(NSUInteger idx, void (^proceed)(void)) {
                if (idx == 0) {
                    resumeDisposeCookie2 = [proceed copy];
                    return;
                }
                proceed();
            });
            dispatchFfiCommand(@{
                @"slotToken":@"areal.browser.slot.import.dispose",
                @"expectedViewGen":@1,
                @"requestId":@"p1-4-mid-dispose",
                @"timeoutMs":@15000,
                @"op":@"importChromeCookies",
                @"expectedDocEpoch":@(slot2.docEpoch),
                @"expectedOrigin":slot2.origin
            }, disposePtr);
            waitFor(^BOOL { return resumeDisposeCookie2 != nil; });
            assert(disposePtr->reply == nil);
            [ARealBrowserSlot disposeView:view2];
            waitFor(^BOOL { return disposePtr->reply != nil; });
            // Assert partial-write receipt against shared WKHTTPCookieStore BEFORE cleanup.
            assert(disposePtr->calls == 1);
            assert([disposePtr->reply[@"error"] isEqual:@"CANCELLED"]);
            assert([disposePtr->reply[@"written"] unsignedIntegerValue] == 1);
            assert(cookies(view).count == 1);
            void (^resumeDisposeNow)(void) = resumeDisposeCookie2;
            resumeDisposeCookie2 = nil;
            resumeDisposeNow();
            [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.2]];
            assert(disposePtr->calls == 1);
            assert([disposePtr->reply[@"error"] isEqual:@"CANCELLED"]);
            assert([disposePtr->reply[@"written"] unsignedIntegerValue] == 1);
            assert(cookies(view).count == 1); // Cookies #2 and #3 were NEVER submitted.
            // Confirm mainStoreQueue was released cleanly and is not wedged.
            assert(!clearAll(slot)[@"error"] && cookies(view).count == 0);
        }

        arealCookieImportSetTestHooks(nil, nil, nil, nil, 0);
        [ARealBrowserSlot disposeView:view];
    }
    waitFor(^BOOL { return !profile; });
    __block BOOL removed = NO;
    [WKWebsiteDataStore removeDataStoreForIdentifier:testStoreID completionHandler:^(NSError *error) {
        assert(!error);
        removed = YES;
    }];
    waitFor(^BOOL { return removed; });
    [NSFileManager.defaultManager removeItemAtPath:fixtureDir error:nil];
    puts("PASS synthetic Chrome v10 cookie migration, WAL snapshot, PSL/IDNA, Keychain denial, cancellation and isolation");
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
            testChromeCookieMigration(slot);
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
