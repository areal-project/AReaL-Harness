#import "CookieImport.h"
#import <CommonCrypto/CommonCryptor.h>
#import <CommonCrypto/CommonDigest.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <Security/Security.h>
#import <arpa/inet.h>
#import <fcntl.h>
#import <sqlite3.h>
#import <string.h>
#import <sys/stat.h>
#import <unistd.h>

static const int64_t kChromeEpochOffsetMicros = 11644473600000000LL;
static const uint32_t kDefaultBusyTimeoutMs = 1500; // Strictly <= 2000ms.
#define kAES128KeyLength 16
#define kSHA256DigestLength CC_SHA256_DIGEST_LENGTH

@interface AREALCookieScope ()
@property (nonatomic, copy, readwrite) NSString *activeUrlHost;
@property (nonatomic, copy, readwrite) NSString *registrableDomain;
@property (nonatomic, readwrite) BOOL exactHostOnly;
@property (nonatomic, readwrite) BOOL isIPv6;
@end

@implementation AREALCookieScope
@end

@interface AREALCookieImportBatch ()
@property (nonatomic, copy, readwrite) NSString *status;
@property (nonatomic, copy, readwrite) NSArray<NSHTTPCookie *> *cookies;
@property (nonatomic, readwrite) NSUInteger skipped;
@property (nonatomic, readwrite) NSUInteger failed;
@end

@implementation AREALCookieImportBatch
+ (instancetype)batchWithStatus:(NSString *)status
                        cookies:(NSArray<NSHTTPCookie *> *)cookies
                        skipped:(NSUInteger)skipped
                         failed:(NSUInteger)failed {
    AREALCookieImportBatch *batch = [AREALCookieImportBatch new];
    batch.status = status;
    batch.cookies = cookies;
    batch.skipped = skipped;
    batch.failed = failed;
    return batch;
}
@end

#ifdef AREAL_SLOT_TEST_STORE
static NSString *gTestDbPath = nil;
static AREALTestSecretProvider gTestSecretProvider = nil;
static AREALTestStagingObserver gTestStagingObserver = nil;
static AREALTestBeforeWriteHook gTestBeforeWriteHook = nil;
static int gTestBusyTimeoutMs = 0;

void arealCookieImportSetTestHooks(
    NSString *dbPath,
    AREALTestSecretProvider secretProvider,
    AREALTestStagingObserver stagingObserver,
    AREALTestBeforeWriteHook beforeWriteHook,
    int busyTimeoutMs) {
    @synchronized (AREALCookieScope.class) {
        gTestDbPath = [dbPath copy];
        gTestSecretProvider = [secretProvider copy];
        gTestStagingObserver = [stagingObserver copy];
        gTestBeforeWriteHook = [beforeWriteHook copy];
        gTestBusyTimeoutMs = busyTimeoutMs;
    }
}

void arealCookieImportInvokeBeforeWriteHook(void) {
    AREALTestBeforeWriteHook hook = nil;
    @synchronized (AREALCookieScope.class) {
        hook = gTestBeforeWriteHook;
    }
    if (hook) hook();
}
#endif

static void secureZero(void *ptr, size_t len) {
    if (ptr && len > 0) {
        memset_s(ptr, len, 0, len);
    }
}

static BOOL constantTimeEqual(const uint8_t *a, const uint8_t *b, size_t len) {
    uint8_t diff = 0;
    for (size_t i = 0; i < len; i++) {
        diff |= (uint8_t)(a[i] ^ b[i]);
    }
    return diff == 0;
}

// RFC 3492 Punycode encoder for a single NFC-normalized lowercase Unicode label.
static uint32_t punycodeAdapt(uint32_t delta, uint32_t numPoints, BOOL firstTime) {
    delta = firstTime ? (delta / 700) : (delta / 2);
    delta += delta / numPoints;
    uint32_t k = 0;
    while (delta > ((36 - 1) * 26) / 2) {
        delta /= (36 - 1);
        k += 36;
    }
    return k + (((36 - 1 + 1) * delta) / (delta + 38));
}

static char punycodeDigit(uint32_t d) {
    return (d < 26) ? (char)('a' + d) : (char)('0' + (d - 26));
}

static NSString *encodePunycodeLabel(NSString *rawLabel) {
    if (!rawLabel.length) return nil;
    NSString *normalized = rawLabel.precomposedStringWithCanonicalMapping.lowercaseString;
    if (!normalized.length) return nil;

    // Decode UTF-32 codepoints.
    NSUInteger maxCount = normalized.length;
    uint32_t *cps = calloc(maxCount, sizeof(uint32_t));
    if (!cps) return nil;
    NSUInteger count = 0;
    BOOL allAscii = YES;
    NSUInteger i = 0;
    while (i < normalized.length) {
        unichar c1 = [normalized characterAtIndex:i++];
        uint32_t cp = c1;
        if (c1 >= 0xD800 && c1 <= 0xDBFF && i < normalized.length) {
            unichar c2 = [normalized characterAtIndex:i];
            if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
                i++;
                cp = 0x10000 + (((uint32_t)(c1 - 0xD800) << 10) | (uint32_t)(c2 - 0xDC00));
            }
        }
        if (cp >= 0x80) allAscii = NO;
        cps[count++] = cp;
    }

    NSString *result = nil;
    if (allAscii) {
        BOOL ok = count <= 63 && cps[0] != '-' && cps[count - 1] != '-';
        for (NSUInteger j = 0; ok && j < count; j++) {
            uint32_t ch = cps[j];
            if (!((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-')) {
                ok = NO;
            }
        }
        if (ok) result = normalized;
        free(cps);
        return result;
    }

    NSMutableString *out = [NSMutableString stringWithString:@"xn--"];
    uint32_t basicCount = 0;
    for (NSUInteger j = 0; j < count; j++) {
        uint32_t cp = cps[j];
        if (cp < 0x80) {
            if (!((cp >= 'a' && cp <= 'z') || (cp >= '0' && cp <= '9') || cp == '-')) {
                free(cps);
                return nil;
            }
            [out appendFormat:@"%c", (char)cp];
            basicCount++;
        }
    }
    uint32_t handled = basicCount;
    if (basicCount > 0) [out appendString:@"-"];

    uint32_t n = 128;
    uint32_t delta = 0;
    uint32_t bias = 72;
    while (handled < count) {
        uint32_t m = UINT32_MAX;
        for (NSUInteger j = 0; j < count; j++) {
            if (cps[j] >= n && cps[j] < m) m = cps[j];
        }
        if (m == UINT32_MAX || (m - n) > (UINT32_MAX - delta) / (handled + 1)) {
            free(cps);
            return nil;
        }
        delta += (m - n) * (handled + 1);
        n = m;
        for (NSUInteger j = 0; j < count; j++) {
            uint32_t cp = cps[j];
            if (cp < n) {
                if (++delta == 0) { free(cps); return nil; }
            } else if (cp == n) {
                uint32_t q = delta;
                for (uint32_t k = 36; ; k += 36) {
                    uint32_t t = (k <= bias) ? 1 : ((k >= bias + 26) ? 26 : (k - bias));
                    if (q < t) break;
                    uint32_t digit = t + ((q - t) % (36 - t));
                    [out appendFormat:@"%c", punycodeDigit(digit)];
                    q = (q - t) / (36 - t);
                }
                [out appendFormat:@"%c", punycodeDigit(q)];
                bias = punycodeAdapt(delta, handled + 1, handled == basicCount);
                delta = 0;
                handled++;
            }
        }
        delta++;
        n++;
    }
    free(cps);
    if (out.length > 63 || [out hasPrefix:@"-"] || [out hasSuffix:@"-"]) return nil;
    return [out copy];
}

#ifdef AREAL_SLOT_TEST_STORE
NSString *arealCookieImportEncodePunycodeLabel(NSString *label) {
    return encodePunycodeLabel(label);
}
#endif

static NSString *normalizeDnsName(NSString *raw) {
    if (!raw.length || raw.length > 512) return nil;
    // Map UTS#46 Unicode dot equivalents to ASCII '.'.
    NSMutableString *s = [raw mutableCopy];
    [s replaceOccurrencesOfString:@"\u3002" withString:@"." options:0 range:NSMakeRange(0, s.length)];
    [s replaceOccurrencesOfString:@"\uFF0E" withString:@"." options:0 range:NSMakeRange(0, s.length)];
    [s replaceOccurrencesOfString:@"\uFF61" withString:@"." options:0 range:NSMakeRange(0, s.length)];
    if ([s hasSuffix:@"."]) {
        [s deleteCharactersInRange:NSMakeRange(s.length - 1, 1)];
    }
    if (!s.length || [s hasPrefix:@"."]) return nil;
    NSArray<NSString *> *parts = [s componentsSeparatedByString:@"."];
    NSMutableArray<NSString *> *encoded = [NSMutableArray arrayWithCapacity:parts.count];
    for (NSString *part in parts) {
        NSString *lbl = encodePunycodeLabel(part);
        if (!lbl.length) return nil;
        [encoded addObject:lbl];
    }
    NSString *joined = [encoded componentsJoinedByString:@"."];
    return joined.length <= 253 ? joined : nil;
}

// Curated ICANN multi-part ccTLD suffixes + major private/multi-tenant public
// suffixes so cookies are never widened across multi-tenant hosting suffixes.
static NSSet<NSString *> *multiPartPublicSuffixes(void) {
    static NSSet<NSString *> *set = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        set = [NSSet setWithArray:@[
            // 3-label suffixes
            @"s3.amazonaws.com", @"compute.amazonaws.com", @"execute-api.amazonaws.com",
            @"blob.core.windows.net", @"cloudapp.azure.com", @"up.railway.app",
            @"storage.googleapis.com", @"s3-website.amazonaws.com",
            // 2-label ICANN ccTLD suffixes
            @"co.uk", @"org.uk", @"ac.uk", @"gov.uk", @"me.uk", @"net.uk", @"ltd.uk", @"plc.uk", @"sch.uk",
            @"com.au", @"net.au", @"org.au", @"edu.au", @"gov.au", @"asn.au", @"id.au",
            @"co.jp", @"ne.jp", @"or.jp", @"go.jp", @"ac.jp", @"ed.jp", @"gr.jp", @"lg.jp", @"ad.jp",
            @"com.cn", @"net.cn", @"org.cn", @"gov.cn", @"edu.cn", @"ac.cn",
            @"com.hk", @"edu.hk", @"gov.hk", @"idv.hk", @"net.hk", @"org.hk",
            @"com.tw", @"edu.tw", @"gov.tw", @"idv.tw", @"net.tw", @"org.tw",
            @"com.sg", @"edu.sg", @"gov.sg", @"net.sg", @"org.sg",
            @"com.br", @"net.br", @"org.br", @"gov.br", @"edu.br",
            @"co.kr", @"or.kr", @"ne.kr", @"go.kr", @"re.kr", @"pe.kr", @"ac.kr",
            @"co.in", @"net.in", @"org.in", @"gen.in", @"firm.in", @"ind.in", @"nic.in", @"ac.in", @"edu.in", @"res.in", @"gov.in",
            @"co.nz", @"net.nz", @"org.nz", @"govt.nz", @"ac.nz",
            @"co.za", @"org.za", @"net.za", @"gov.za", @"ac.za",
            @"com.mx", @"org.mx", @"gob.mx", @"edu.mx", @"net.mx",
            @"com.ar", @"org.ar", @"gov.ar", @"edu.ar", @"net.ar",
            @"com.tr", @"net.tr", @"org.tr", @"gov.tr", @"edu.tr",
            @"co.il", @"org.il", @"net.il", @"ac.il", @"gov.il",
            @"co.id", @"or.id", @"ac.id", @"go.id", @"web.id",
            @"com.my", @"net.my", @"org.my", @"gov.my", @"edu.my",
            @"com.ph", @"net.ph", @"org.ph", @"gov.ph", @"edu.ph",
            @"com.vn", @"net.vn", @"org.vn", @"gov.vn", @"edu.vn",
            @"co.th", @"in.th", @"ac.th", @"go.th", @"or.th",
            @"com.pl", @"net.pl", @"org.pl", @"info.pl",
            @"com.ua", @"org.ua", @"net.ua", @"gov.ua",
            @"com.ru", @"net.ru", @"org.ru", @"spb.ru", @"msk.ru",
            @"com.es", @"nom.es", @"org.es", @"gob.es", @"edu.es",
            @"com.fr", @"asso.fr", @"nom.fr", @"tm.fr",
            @"com.de", @"eu.org", @"us.org", @"uk.com", @"us.com", @"de.com", @"cn.com", @"jpn.com", @"co.com",
            // 2-label Private / Multi-Tenant Platform Public Suffixes
            @"github.io", @"githubusercontent.com", @"gitlab.io",
            @"vercel.app", @"now.sh", @"netlify.app", @"netlify.com",
            @"pages.dev", @"workers.dev", @"r2.dev", @"fly.dev",
            @"render.com", @"onrender.com", @"herokuapp.com", @"herokudns.com",
            @"firebaseapp.com", @"web.app", @"appspot.com", @"cloudfunctions.net", @"run.app", @"googleusercontent.com",
            @"amazonaws.com", @"cloudfront.net", @"azurewebsites.net", @"azurestaticapps.net",
            @"surge.sh", @"glitch.me", @"replit.dev", @"repl.co", @"railway.app", @"deno.dev",
            @"supabase.co", @"supabase.in", @"ngrok.io", @"ngrok-free.app", @"trycloudflare.com",
            @"hf.space", @"streamlit.app", @"pythonanywhere.com",
            @"readthedocs.io", @"gitbook.io", @"notion.site", @"webflow.io",
            @"wixsite.com", @"wordpress.com", @"blogspot.com", @"tumblr.com",
            @"myshopify.com", @"squarespace.com", @"bitbucket.io", @"codeberg.page",
            @"srht.site", @"neocities.org", @"koyeb.app", @"zeabur.app",
            @"duckdns.org", @"ddns.net"
        ]];
    });
    return set;
}

AREALCookieScope *arealResolveCookieScope(NSString *rawHost) {
    if (!rawHost.length) return nil;
    NSString *trimmed = rawHost;
    // Reject whitespace or control characters.
    if ([trimmed rangeOfCharacterFromSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].location != NSNotFound) {
        return nil;
    }

    // Check IPv6 literal (with or without brackets).
    NSString *unbracketed = trimmed;
    if ([trimmed hasPrefix:@"["] && [trimmed hasSuffix:@"]"] && trimmed.length > 2) {
        unbracketed = [trimmed substringWithRange:NSMakeRange(1, trimmed.length - 2)];
    }
    struct in6_addr v6;
    if (inet_pton(AF_INET6, unbracketed.UTF8String, &v6) == 1) {
        char canonical[INET6_ADDRSTRLEN];
        if (!inet_ntop(AF_INET6, &v6, canonical, sizeof(canonical))) return nil;
        NSString *host = @(canonical).lowercaseString;
        AREALCookieScope *scope = [AREALCookieScope new];
        scope.activeUrlHost = host;
        scope.registrableDomain = host;
        scope.exactHostOnly = YES;
        scope.isIPv6 = YES;
        return scope;
    }

    // Check IPv4 literal.
    struct in_addr v4;
    if (inet_pton(AF_INET, trimmed.UTF8String, &v4) == 1) {
        char canonical[INET_ADDRSTRLEN];
        if (!inet_ntop(AF_INET, &v4, canonical, sizeof(canonical))) return nil;
        NSString *host = @(canonical);
        AREALCookieScope *scope = [AREALCookieScope new];
        scope.activeUrlHost = host;
        scope.registrableDomain = host;
        scope.exactHostOnly = YES;
        scope.isIPv6 = NO;
        return scope;
    }

    // Normalize DNS name (Unicode/IDNA -> lowercase Punycode ASCII).
    NSString *normalized = normalizeDnsName(trimmed);
    if (!normalized.length) return nil;

    // Exact host only for localhost (and *.localhost to prevent cross-subdomain widening).
    if ([normalized isEqual:@"localhost"] || [normalized hasSuffix:@".localhost"]) {
        AREALCookieScope *scope = [AREALCookieScope new];
        scope.activeUrlHost = normalized;
        scope.registrableDomain = normalized;
        scope.exactHostOnly = YES;
        scope.isIPv6 = NO;
        return scope;
    }

    NSArray<NSString *> *labels = [normalized componentsSeparatedByString:@"."];
    // Reject single-label bare TLDs (e.g., "com", "org").
    if (labels.count < 2) return nil;

    NSSet<NSString *> *multi = multiPartPublicSuffixes();
    NSUInteger suffixLen = 1;
    if (labels.count >= 3) {
        NSString *tail3 = [[labels subarrayWithRange:NSMakeRange(labels.count - 3, 3)] componentsJoinedByString:@"."];
        if ([multi containsObject:tail3]) suffixLen = 3;
    }
    if (suffixLen == 1 && labels.count >= 2) {
        NSString *tail2 = [[labels subarrayWithRange:NSMakeRange(labels.count - 2, 2)] componentsJoinedByString:@"."];
        if ([multi containsObject:tail2]) suffixLen = 2;
    }

    // Reject bare public suffixes (e.g., "co.uk", "github.io", "vercel.app", "s3.amazonaws.com").
    if (labels.count <= suffixLen) return nil;

    NSUInteger regCount = suffixLen + 1;
    NSString *regDomain = [[labels subarrayWithRange:NSMakeRange(labels.count - regCount, regCount)]
        componentsJoinedByString:@"."];

    AREALCookieScope *scope = [AREALCookieScope new];
    scope.activeUrlHost = normalized;
    scope.registrableDomain = regDomain;
    scope.exactHostOnly = NO;
    scope.isIPv6 = NO;
    return scope;
}

static BOOL cookieHostMatchesScope(NSString *rawHostKey, AREALCookieScope *scope) {
    if (!rawHostKey.length) return NO;
    if ([rawHostKey rangeOfCharacterFromSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].location != NSNotFound) {
        return NO;
    }
    if (scope.exactHostOnly) {
        NSString *lower = rawHostKey.lowercaseString;
        if (scope.isIPv6) {
            NSString *bracketed = [NSString stringWithFormat:@"[%@]", scope.activeUrlHost];
            return [lower isEqual:scope.activeUrlHost] || [lower isEqual:bracketed];
        }
        return [lower isEqual:scope.activeUrlHost];
    }
    BOOL leadingDot = [rawHostKey hasPrefix:@"."];
    NSString *bare = leadingDot ? [rawHostKey substringFromIndex:1] : rawHostKey;
    NSString *normBare = normalizeDnsName(bare);
    if (!normBare.length) return NO;
    if ([normBare isEqual:scope.registrableDomain]) return YES;
    return [normBare hasSuffix:[@"." stringByAppendingString:scope.registrableDomain]];
}

static NSString *escapeSqlLike(NSString *input) {
    NSMutableString *out = [NSMutableString stringWithCapacity:input.length];
    for (NSUInteger i = 0; i < input.length; i++) {
        unichar c = [input characterAtIndex:i];
        if (c == '\\' || c == '%' || c == '_') [out appendString:@"\\"];
        [out appendFormat:@"%C", c];
    }
    return out;
}

NSString *arealDefaultChromeCookiesPath(void) {
#ifdef AREAL_SLOT_TEST_STORE
    @synchronized (AREALCookieScope.class) {
        if (gTestDbPath) return gTestDbPath;
    }
#endif
    NSString *home = NSHomeDirectory();
    if (!home.length) return nil;
    NSString *profileDir = [home stringByAppendingPathComponent:@"Library/Application Support/Google/Chrome/Default"];
    NSFileManager *fm = NSFileManager.defaultManager;
    for (NSString *rel in @[@"Cookies", @"Network/Cookies"]) {
        NSString *candidate = [profileDir stringByAppendingPathComponent:rel];
        BOOL isDir = NO;
        if ([fm fileExistsAtPath:candidate isDirectory:&isDir] && !isDir) {
            return candidate;
        }
    }
    return nil;
}

static OSStatus readChromeSafeStorageSecret(NSData **outSecret) {
    *outSecret = nil;
#ifdef AREAL_SLOT_TEST_STORE
    AREALTestSecretProvider provider = nil;
    @synchronized (AREALCookieScope.class) {
        provider = gTestSecretProvider;
    }
    if (provider) {
        return provider(outSecret);
    }
#endif
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: @"Chrome Safe Storage",
        (__bridge id)kSecAttrAccount: @"Chrome",
        (__bridge id)kSecReturnData: @YES,
        (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne,
    };
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (status == errSecSuccess && result != NULL) {
        NSData *data = CFBridgingRelease(result);
        if ([data isKindOfClass:NSData.class]) {
            *outSecret = data;
            return errSecSuccess;
        }
        return errSecDecode;
    }
    if (result) CFRelease(result);
    return status;
}

static BOOL isKeychainDeniedStatus(OSStatus status) {
    return status == errSecAuthFailed ||
           status == errSecUserCanceled ||
           status == errSecInteractionNotAllowed;
}

@interface AREALRawCookieRow : NSObject
@property (nonatomic, copy) NSString *hostKey;
@property (nonatomic, copy) NSString *name;
@property (nonatomic, copy) NSString *path;
@property (nonatomic) int64_t expiresUtc;
@property (nonatomic) BOOL hasExpires;
@property (nonatomic) BOOL isSecure;
@property (nonatomic) BOOL isHttpOnly;
@property (nonatomic) int64_t sameSite;
@property (nonatomic, copy) NSString *plainValue;
@property (nonatomic, copy) NSData *encryptedValue;
@end

@implementation AREALRawCookieRow
@end

static NSString *decryptV10Value(
    NSData *encrypted,
    const uint8_t key[kAES128KeyLength],
    NSString *hostKey,
    NSInteger schemaVersion) {
    if (encrypted.length <= 3) return nil;
    const uint8_t *bytes = (const uint8_t *)encrypted.bytes;
    if (memcmp(bytes, "v10", 3) != 0) return nil;

    const uint8_t *cipher = bytes + 3;
    size_t cipherLen = encrypted.length - 3;
    if (cipherLen == 0 || (cipherLen % kCCBlockSizeAES128) != 0) return nil;

    uint8_t iv[kCCBlockSizeAES128];
    memset(iv, 0x20, sizeof(iv));

    size_t outCap = cipherLen + kCCBlockSizeAES128;
    uint8_t *outBuf = calloc(1, outCap);
    if (!outBuf) return nil;

    size_t outLen = 0;
    CCCryptorStatus ccStatus = CCCrypt(
        kCCDecrypt,
        kCCAlgorithmAES,
        kCCOptionPKCS7Padding,
        key,
        kAES128KeyLength,
        iv,
        cipher,
        cipherLen,
        outBuf,
        outCap,
        &outLen);

    NSString *decoded = nil;
    if (ccStatus == kCCSuccess) {
        const uint8_t *payload = outBuf;
        size_t payloadLen = outLen;
        BOOL digestOk = YES;
        if (schemaVersion >= 24) {
            if (outLen < kSHA256DigestLength) {
                digestOk = NO;
            } else {
                const char *hostUtf8 = hostKey.UTF8String;
                uint8_t expectedDigest[kSHA256DigestLength];
                CC_SHA256(hostUtf8, (CC_LONG)strlen(hostUtf8), expectedDigest);
                digestOk = constantTimeEqual(outBuf, expectedDigest, kSHA256DigestLength);
                secureZero(expectedDigest, sizeof(expectedDigest));
                payload = outBuf + kSHA256DigestLength;
                payloadLen = outLen - kSHA256DigestLength;
            }
        }
        if (digestOk) {
            decoded = [[NSString alloc] initWithBytes:payload length:payloadLen encoding:NSUTF8StringEncoding];
        }
    }
    secureZero(outBuf, outCap);
    free(outBuf);
    return decoded;
}

static NSHTTPCookie *buildHttpCookie(AREALRawCookieRow *row, NSString *value, NSTimeInterval nowUnix) {
    if (!row.name.length) return nil;

    NSMutableDictionary<NSHTTPCookiePropertyKey, id> *props = [NSMutableDictionary dictionary];
    props[NSHTTPCookieName] = row.name;
    props[NSHTTPCookieValue] = value;
    props[NSHTTPCookiePath] = row.path.length ? row.path : @"/";

    BOOL domainCookie = [row.hostKey hasPrefix:@"."];
    if (domainCookie) {
        props[NSHTTPCookieDomain] = row.hostKey;
    } else {
        // Host-only cookie: omit NSHTTPCookieDomain and bind via NSHTTPCookieOriginURL
        // so Foundation & WKHTTPCookieStore preserve hostOnly (no leading dot).
        NSString *hostForUrl = row.hostKey;
        if ([hostForUrl containsString:@":"] && ![hostForUrl hasPrefix:@"["]) {
            hostForUrl = [NSString stringWithFormat:@"[%@]", hostForUrl];
        }
        NSURL *originUrl = [NSURL URLWithString:[NSString stringWithFormat:@"%@://%@/",
            row.isSecure ? @"https" : @"http", hostForUrl]];
        if (!originUrl) return nil;
        props[NSHTTPCookieOriginURL] = originUrl;
    }

    if (row.isSecure) {
        props[NSHTTPCookieSecure] = @"TRUE";
    }
    if (row.isHttpOnly) {
        props[(NSHTTPCookiePropertyKey)@"HttpOnly"] = @"TRUE";
    }
    if (row.sameSite == 1) {
        props[NSHTTPCookieSameSitePolicy] = NSHTTPCookieSameSiteLax;
    } else if (row.sameSite == 2) {
        props[NSHTTPCookieSameSitePolicy] = NSHTTPCookieSameSiteStrict;
    }

    if (row.hasExpires && row.expiresUtc > 0) {
        NSTimeInterval unixSeconds = (double)(row.expiresUtc - kChromeEpochOffsetMicros) / 1000000.0;
        if (unixSeconds <= nowUnix) {
            return nil; // Expired cookie: caller treats as skipped.
        }
        props[NSHTTPCookieExpires] = [NSDate dateWithTimeIntervalSince1970:unixSeconds];
    }

    return [NSHTTPCookie cookieWithProperties:props];
}

static NSString *sqliteText(sqlite3_stmt *stmt, int col) {
    const unsigned char *text = sqlite3_column_text(stmt, col);
    int len = sqlite3_column_bytes(stmt, col);
    if (!text || len <= 0) return @"";
    return [[NSString alloc] initWithBytes:text length:(NSUInteger)len encoding:NSUTF8StringEncoding] ?: @"";
}

AREALCookieImportBatch *arealPrepareChromeCookieImport(
    NSString *sourceDbPath,
    AREALCookieScope *scope) {
    if (!sourceDbPath.length || !scope) {
        return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
    }

    BOOL isDir = NO;
    if (![NSFileManager.defaultManager fileExistsAtPath:sourceDbPath isDirectory:&isDir] || isDir) {
        return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
    }

    int busyTimeoutMs = (int)kDefaultBusyTimeoutMs;
#ifdef AREAL_SLOT_TEST_STORE
    AREALTestStagingObserver stagingObserver = nil;
    @synchronized (AREALCookieScope.class) {
        if (gTestBusyTimeoutMs > 0 && gTestBusyTimeoutMs <= 2000) {
            busyTimeoutMs = gTestBusyTimeoutMs;
        }
        stagingObserver = gTestStagingObserver;
    }
#endif

    // Create private 0700 staging directory and 0600 staged DB file, cleaned up
    // deterministically in @finally on every exit path.
    NSString *tmpBase = NSTemporaryDirectory() ?: @"/tmp";
    NSString *tmpl = [tmpBase stringByAppendingPathComponent:@"areal-cookie-stage-XXXXXX"];
    char *dirBuf = strdup(tmpl.fileSystemRepresentation);
    if (!dirBuf) {
        return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
    }
    if (!mkdtemp(dirBuf)) {
        free(dirBuf);
        return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
    }
    chmod(dirBuf, 0700);
    NSString *stagingDir = [NSFileManager.defaultManager stringWithFileSystemRepresentation:dirBuf length:strlen(dirBuf)];
    free(dirBuf);

    NSString *stagedPath = [stagingDir stringByAppendingPathComponent:@"staged.sqlite"];
    sqlite3 *srcDb = NULL;
    sqlite3 *dstDb = NULL;
    uint8_t derivedKey[kAES128KeyLength];
    memset(derivedKey, 0, sizeof(derivedKey));

    @try {
        int fd = open(stagedPath.fileSystemRepresentation, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0600);
        if (fd < 0) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }
        close(fd);
        chmod(stagedPath.fileSystemRepresentation, 0600);

#ifdef AREAL_SLOT_TEST_STORE
        if (stagingObserver) {
            stagingObserver(stagingDir, stagedPath);
        }
#endif

        // 1. Open source DB read-only and take an online sqlite3_backup snapshot.
        int rc = sqlite3_open_v2(sourceDbPath.fileSystemRepresentation, &srcDb, SQLITE_OPEN_READONLY, NULL);
        if (rc != SQLITE_OK || !srcDb) {
            NSString *st = (rc == SQLITE_BUSY || rc == SQLITE_LOCKED) ? @"busy" : @"unsupported";
            return [AREALCookieImportBatch batchWithStatus:st cookies:@[] skipped:0 failed:0];
        }
        sqlite3_busy_timeout(srcDb, busyTimeoutMs);

        rc = sqlite3_open_v2(stagedPath.fileSystemRepresentation, &dstDb, SQLITE_OPEN_READWRITE, NULL);
        if (rc != SQLITE_OK || !dstDb) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }

        sqlite3_backup *backup = sqlite3_backup_init(dstDb, "main", srcDb, "main");
        if (!backup) {
            int err = sqlite3_errcode(dstDb);
            int srcErr = sqlite3_errcode(srcDb);
            BOOL isBusy = (err == SQLITE_BUSY || err == SQLITE_LOCKED || srcErr == SQLITE_BUSY || srcErr == SQLITE_LOCKED);
            return [AREALCookieImportBatch batchWithStatus:(isBusy ? @"busy" : @"unsupported") cookies:@[] skipped:0 failed:0];
        }

        uint64_t deadlineNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + (uint64_t)busyTimeoutMs * NSEC_PER_MSEC;
        do {
            rc = sqlite3_backup_step(backup, 256);
            if (rc == SQLITE_BUSY || rc == SQLITE_LOCKED) {
                if (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) >= deadlineNs) {
                    break;
                }
                sqlite3_sleep(20);
            }
        } while (rc == SQLITE_OK || rc == SQLITE_BUSY || rc == SQLITE_LOCKED);

        int finishRc = sqlite3_backup_finish(backup);
        sqlite3_close(srcDb);
        srcDb = NULL;

        if (rc != SQLITE_DONE || finishRc != SQLITE_OK) {
            BOOL isBusy = (rc == SQLITE_BUSY || rc == SQLITE_LOCKED || finishRc == SQLITE_BUSY || finishRc == SQLITE_LOCKED);
            return [AREALCookieImportBatch batchWithStatus:(isBusy ? @"busy" : @"unsupported") cookies:@[] skipped:0 failed:0];
        }

        // 2. Keep the private 0600 staged snapshot open in query-only mode so WAL-header
        // snapshots do not fail with SQLITE_CANTOPEN when reopened without a -shm file.
        sqlite3_exec(dstDb, "PRAGMA query_only = ON;", NULL, NULL, NULL);
        sqlite3 *readDb = dstDb;

        sqlite3_stmt *checkStmt = NULL;
        rc = sqlite3_prepare_v2(readDb, "PRAGMA quick_check;", -1, &checkStmt, NULL);
        if (rc != SQLITE_OK || !checkStmt) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }
        BOOL quickCheckOk = NO;
        int checkRows = 0;
        while ((rc = sqlite3_step(checkStmt)) == SQLITE_ROW) {
            checkRows++;
            NSString *val = sqliteText(checkStmt, 0);
            if (checkRows == 1 && [val.lowercaseString isEqual:@"ok"]) {
                quickCheckOk = YES;
            } else {
                quickCheckOk = NO;
            }
        }
        sqlite3_finalize(checkStmt);
        if (rc != SQLITE_DONE || !quickCheckOk || checkRows != 1) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }

        // 3. Read schema version from meta table.
        sqlite3_stmt *metaStmt = NULL;
        rc = sqlite3_prepare_v2(readDb, "SELECT value FROM meta WHERE key = 'version' LIMIT 1;", -1, &metaStmt, NULL);
        if (rc != SQLITE_OK || !metaStmt) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }
        NSInteger schemaVersion = 0;
        if (sqlite3_step(metaStmt) == SQLITE_ROW) {
            NSString *verStr = sqliteText(metaStmt, 0);
            schemaVersion = verStr.integerValue;
        }
        sqlite3_finalize(metaStmt);
        if (schemaVersion <= 0) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }

        // 4. Inspect cookies table columns.
        sqlite3_stmt *colStmt = NULL;
        rc = sqlite3_prepare_v2(readDb, "PRAGMA table_info(cookies);", -1, &colStmt, NULL);
        if (rc != SQLITE_OK || !colStmt) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }
        NSMutableSet<NSString *> *columns = [NSMutableSet set];
        while (sqlite3_step(colStmt) == SQLITE_ROW) {
            [columns addObject:sqliteText(colStmt, 1).lowercaseString];
        }
        sqlite3_finalize(colStmt);

        for (NSString *req in @[@"host_key", @"name", @"path", @"expires_utc", @"is_secure", @"is_httponly", @"encrypted_value"]) {
            if (![columns containsObject:req]) {
                return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
            }
        }
        BOOL hasValueCol = [columns containsObject:@"value"];
        BOOL hasSameSiteCol = [columns containsObject:@"samesite"];
        BOOL hasExpiresCol = [columns containsObject:@"has_expires"];
        BOOL hasTopFrameCol = [columns containsObject:@"top_frame_site_key"];

        // 5. Query ONLY domain-matching rows in SQL.
        NSString *selectCols = [NSString stringWithFormat:
            @"SELECT host_key, name, path, expires_utc, %@, is_secure, is_httponly, %@, %@, encrypted_value, %@ FROM cookies ",
            hasExpiresCol ? @"has_expires" : @"1",
            hasSameSiteCol ? @"samesite" : @"-1",
            hasValueCol ? @"value" : @"''",
            hasTopFrameCol ? @"top_frame_site_key" : @"''"];

        NSString *whereClause = nil;
        if (scope.exactHostOnly) {
            whereClause = scope.isIPv6
                ? @"WHERE LOWER(host_key) = ?1 OR LOWER(host_key) = ?2"
                : @"WHERE LOWER(host_key) = ?1";
        } else {
            whereClause = @"WHERE LOWER(host_key) = ?1 OR LOWER(host_key) = ?2 OR LOWER(host_key) LIKE ?3 ESCAPE '\\'";
        }
        NSString *sql = [selectCols stringByAppendingString:whereClause];

        sqlite3_stmt *qStmt = NULL;
        rc = sqlite3_prepare_v2(readDb, sql.UTF8String, -1, &qStmt, NULL);
        if (rc != SQLITE_OK || !qStmt) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }

        if (scope.exactHostOnly) {
            sqlite3_bind_text(qStmt, 1, scope.activeUrlHost.UTF8String, -1, SQLITE_TRANSIENT);
            if (scope.isIPv6) {
                NSString *bracketed = [NSString stringWithFormat:@"[%@]", scope.activeUrlHost];
                sqlite3_bind_text(qStmt, 2, bracketed.UTF8String, -1, SQLITE_TRANSIENT);
            }
        } else {
            NSString *dotDomain = [@"." stringByAppendingString:scope.registrableDomain];
            NSString *likePattern = [@"%." stringByAppendingString:escapeSqlLike(scope.registrableDomain)];
            sqlite3_bind_text(qStmt, 1, scope.registrableDomain.UTF8String, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(qStmt, 2, dotDomain.UTF8String, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(qStmt, 3, likePattern.UTF8String, -1, SQLITE_TRANSIENT);
        }

        NSMutableArray<AREALRawCookieRow *> *rows = [NSMutableArray array];
        NSUInteger skipped = 0;
        NSUInteger failed = 0;
        BOOL hasV10Encrypted = NO;
        BOOL hasOtherEncrypted = NO;

        while ((rc = sqlite3_step(qStmt)) == SQLITE_ROW) {
            NSString *hostKey = sqliteText(qStmt, 0);
            NSString *topFrameKey = sqliteText(qStmt, 10);
            // Skip CHIPS / partitioned rows with non-empty top_frame_site_key.
            if (topFrameKey.length > 0) {
                skipped++;
                continue;
            }
            if (!cookieHostMatchesScope(hostKey, scope)) {
                skipped++;
                continue;
            }

            AREALRawCookieRow *row = [AREALRawCookieRow new];
            row.hostKey = hostKey;
            row.name = sqliteText(qStmt, 1);
            row.path = sqliteText(qStmt, 2);
            row.expiresUtc = sqlite3_column_int64(qStmt, 3);
            row.hasExpires = sqlite3_column_int64(qStmt, 4) != 0;
            row.isSecure = sqlite3_column_int64(qStmt, 5) != 0;
            row.isHttpOnly = sqlite3_column_int64(qStmt, 6) != 0;
            row.sameSite = sqlite3_column_int64(qStmt, 7);
            row.plainValue = sqliteText(qStmt, 8);

            const void *blob = sqlite3_column_blob(qStmt, 9);
            int blobLen = sqlite3_column_bytes(qStmt, 9);
            if (blob && blobLen > 0) {
                row.encryptedValue = [NSData dataWithBytes:blob length:(NSUInteger)blobLen];
                if (blobLen > 3 && memcmp(blob, "v10", 3) == 0) {
                    hasV10Encrypted = YES;
                } else {
                    hasOtherEncrypted = YES;
                }
            } else {
                row.encryptedValue = [NSData data];
            }
            [rows addObject:row];
        }
        sqlite3_finalize(qStmt);
        sqlite3_close(dstDb);
        dstDb = NULL;

        if (rc != SQLITE_DONE) {
            return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
        }

        if (rows.count == 0) {
            return [AREALCookieImportBatch batchWithStatus:@"ok" cookies:@[] skipped:skipped failed:failed];
        }

        BOOL hasKey = NO;
        if (hasV10Encrypted) {
            NSData *secretData = nil;
            OSStatus kcStatus = readChromeSafeStorageSecret(&secretData);
            if (kcStatus != errSecSuccess || !secretData.length) {
                if (isKeychainDeniedStatus(kcStatus)) {
                    return [AREALCookieImportBatch batchWithStatus:@"denied" cookies:@[] skipped:0 failed:0];
                }
                return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
            }
            // Copy secret into mutable buffer so we can zero it immediately after PBKDF2.
            size_t secretLen = secretData.length;
            char *secretBuf = malloc(secretLen);
            if (!secretBuf) {
                return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
            }
            memcpy(secretBuf, secretData.bytes, secretLen);
            secretData = nil;

            static const uint8_t kSalt[] = "saltysalt";
            int pbkdfRc = CCKeyDerivationPBKDF(
                kCCPBKDF2,
                secretBuf,
                secretLen,
                kSalt,
                9,
                kCCPRFHmacAlgSHA1,
                1003,
                derivedKey,
                sizeof(derivedKey));
            secureZero(secretBuf, secretLen);
            free(secretBuf);

            if (pbkdfRc != kCCSuccess) {
                return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:0 failed:0];
            }
            hasKey = YES;
        } else if (hasOtherEncrypted) {
            BOOL anyPlaintext = NO;
            for (AREALRawCookieRow *row in rows) {
                if (row.plainValue.length > 0 && row.encryptedValue.length == 0) {
                    anyPlaintext = YES;
                    break;
                }
            }
            if (!anyPlaintext) {
                return [AREALCookieImportBatch batchWithStatus:@"unsupported" cookies:@[] skipped:skipped + rows.count failed:0];
            }
        }

        // 6. Decrypt rows and construct NSHTTPCookie objects in native memory.
        NSMutableArray<NSHTTPCookie *> *cookies = [NSMutableArray arrayWithCapacity:rows.count];
        NSTimeInterval nowUnix = NSDate.date.timeIntervalSince1970;
        for (AREALRawCookieRow *row in rows) {
            NSString *value = nil;
            if (row.encryptedValue.length > 0) {
                if (!hasKey) {
                    skipped++;
                    continue;
                }
                if (row.encryptedValue.length <= 3 || memcmp(row.encryptedValue.bytes, "v10", 3) != 0) {
                    skipped++;
                    continue;
                }
                value = decryptV10Value(row.encryptedValue, derivedKey, row.hostKey, schemaVersion);
                if (!value) {
                    failed++;
                    continue;
                }
            } else if (row.plainValue.length > 0) {
                value = row.plainValue;
            } else {
                skipped++;
                continue;
            }

            if (row.hasExpires && row.expiresUtc > 0) {
                NSTimeInterval unixSeconds = (double)(row.expiresUtc - kChromeEpochOffsetMicros) / 1000000.0;
                if (unixSeconds <= nowUnix) {
                    skipped++;
                    continue;
                }
            }

            NSHTTPCookie *cookie = buildHttpCookie(row, value, nowUnix);
            if (cookie) {
                [cookies addObject:cookie];
            } else {
                failed++;
            }
        }

        return [AREALCookieImportBatch batchWithStatus:@"ok" cookies:cookies skipped:skipped failed:failed];
    } @finally {
        secureZero(derivedKey, sizeof(derivedKey));
        if (srcDb) sqlite3_close(srcDb);
        if (dstDb) sqlite3_close(dstDb);
        if (stagingDir.length) {
            [NSFileManager.defaultManager removeItemAtPath:stagingDir error:nil];
        }
    }
}
