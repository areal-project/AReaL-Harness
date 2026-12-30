#import <Foundation/Foundation.h>

@interface AREALCookieScope : NSObject
@property (nonatomic, copy, readonly) NSString *activeUrlHost;
@property (nonatomic, copy, readonly) NSString *registrableDomain;
@property (nonatomic, readonly) BOOL exactHostOnly;
@property (nonatomic, readonly) BOOL isIPv6;
@end

@interface AREALCookieImportBatch : NSObject
/// One of: "ok", "denied", "busy", "unsupported", "cancelled"
@property (nonatomic, copy, readonly) NSString *status;
@property (nonatomic, copy, readonly) NSArray<NSHTTPCookie *> *cookies;
@property (nonatomic, readonly) NSUInteger skipped;
@property (nonatomic, readonly) NSUInteger failed;
@end

/// Normalize raw host (Unicode/IDNA -> lowercase Punycode ASCII) and resolve its
/// cookie import scope. Returns nil for invalid hosts and bare public suffixes
/// (such as "com", "co.uk", "github.io", "vercel.app").
FOUNDATION_EXTERN AREALCookieScope *arealResolveCookieScope(NSString *rawHost);

/// Resolve the default macOS Chrome Cookies SQLite path at click time.
FOUNDATION_EXTERN NSString *arealDefaultChromeCookiesPath(void);

/// Run the offline SQLite snapshot + Keychain + v10 decryption pipeline purely
/// in native memory. Must be invoked on a background queue (never main queue).
/// Zero raw cookie names/values/keys are logged or returned in status strings.
FOUNDATION_EXTERN AREALCookieImportBatch *arealPrepareChromeCookieImport(
    NSString *sourceDbPath,
    AREALCookieScope *scope);

#ifdef AREAL_SLOT_TEST_STORE
typedef OSStatus (^AREALTestSecretProvider)(NSData **outSecret);
typedef void (^AREALTestStagingObserver)(NSString *dirPath, NSString *stagedDbPath);
typedef void (^AREALTestBeforeWriteHook)(void);
typedef void (^AREALTestAfterCookieWriteHook)(NSUInteger cookieIndex, void (^proceed)(void));

FOUNDATION_EXTERN void arealCookieImportSetTestHooks(
    NSString *dbPath,
    AREALTestSecretProvider secretProvider,
    AREALTestStagingObserver stagingObserver,
    AREALTestBeforeWriteHook beforeWriteHook,
    int busyTimeoutMs);

FOUNDATION_EXTERN void arealCookieImportSetAfterCookieWriteHook(AREALTestAfterCookieWriteHook hook);
FOUNDATION_EXTERN void arealCookieImportInvokeBeforeWriteHook(void);
FOUNDATION_EXTERN void arealCookieImportInvokeAfterCookieWriteHook(NSUInteger cookieIndex, void (^proceed)(void));
FOUNDATION_EXTERN NSString *arealCookieImportEncodePunycodeLabel(NSString *label);
#endif
