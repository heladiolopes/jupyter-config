//go:build darwin && cgo

#import <AppKit/AppKit.h>
#import <JavaScriptCore/JavaScriptCore.h>
#import <WebKit/WebKit.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "desktop_mac.h"
#include "_cgo_export.h"

static NSString *const appName = @"JLab Desktop";
static NSToolbarItemIdentifier const zoomOutItem = @"Zoom Out";
static NSToolbarItemIdentifier const actualSizeItem = @"Actual Size";
static NSToolbarItemIdentifier const zoomInItem = @"Zoom In";
static const NSInteger zoomLevels[] = {50, 67, 80, 90, 100, 110, 125, 150, 175, 200};
enum { actualSizeIndex = 4, zoomLevelCount = sizeof zoomLevels / sizeof zoomLevels[0] };

char *jlab_parse_toml(const char *parser, const char *source) {
    @autoreleasepool {
        NSString *input = [NSString stringWithUTF8String:source];
        if (!input) return NULL;
        JSContext *context = [[JSContext alloc] init];
        __block BOOL failed = NO;
        context.exceptionHandler = ^(JSContext *ctx, JSValue *exception) { failed = YES; };
        [context evaluateScript:@"var exports = Object.create(null);"];
        [context evaluateScript:[NSString stringWithUTF8String:parser]];
        JSValue *encode = [context evaluateScript:
            @"(source => JSON.stringify(exports.parse(source, { integersAsBigInt: true }), function (key, value) {"
             "  const original = this[key];"
             "  if (original instanceof Date || (typeof original === 'number' && !Number.isFinite(original)))"
             "    throw new Error('Unsupported value');"
             "  if (typeof original === 'bigint') return Number(original);"
             "  return value;"
             "}))"];
        JSValue *result = [encode callWithArguments:@[input]];
        if (failed || !result.isString) return NULL;
        return strdup(result.toString.UTF8String);
    }
}

@interface JLabChartList : NSView
@end

@implementation JLabChartList
- (BOOL)isFlipped { return YES; }
@end

static NSTextField *addChartLabel(NSStackView *stack, NSString *text) {
    NSTextField *label = [NSTextField wrappingLabelWithString:text];
    label.selectable = YES;
    [stack addArrangedSubview:label];
    [label.widthAnchor constraintLessThanOrEqualToAnchor:stack.widthAnchor].active = YES;
    return label;
}

@interface JLabApplication : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate,
                                       WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply,
                                       NSToolbarDelegate, NSMenuItemValidation>
@property (strong) NSWindow *window;
@property (strong) WKWebView *webView;
@property (strong) NSDictionary *options;
@property (copy) NSString *origin;
@property (copy) NSString *state;
@property NSRect normalFrame;
@property BOOL running;
@property BOOL failed;
@property BOOL committed;
@property BOOL closing;
@property BOOL fullScreen;
@property NSInteger zoomIndex;
@property (strong) NSButton *zoomOutButton;
@property (strong) NSButton *actualSizeButton;
@property (strong) NSButton *zoomInButton;
@property (strong) NSPanel *chartPanel;
@property (strong) NSStackView *chartPanelBody;
@property (strong) NSDictionary *chartSettings;
@property (strong) NSMutableDictionary<NSString *, NSMutableOrderedSet<NSString *> *> *detectedChartBundles;
@property (strong) NSMutableDictionary<NSString *, NSNumber *> *unsupportedChartURLs;
@property NSUInteger chartReports;
@property BOOL chartSettingsBusy;
- (void)showChartScripts:(id)sender;
- (NSButton *)chartButton:(NSString *)title action:(SEL)action identifier:(NSString *)identifier enabled:(BOOL)enabled;
- (void)open:(NSDictionary *)options charts:(NSString *)charts;
- (void)zoomOut:(id)sender;
- (void)actualSize:(id)sender;
- (void)zoomIn:(id)sender;
- (void)report:(NSString *)message fatal:(BOOL)fatal;
- (void)finish;
@end

static JLabApplication *host;

static NSNumber *number(NSDictionary *value, NSString *key) {
    id entry = value[key];
    return [entry isKindOfClass:NSNumber.class] ? entry : nil;
}

static NSMenu *addMenu(NSMenu *bar, NSString *title) {
    NSMenuItem *item = [bar addItemWithTitle:title action:NULL keyEquivalent:@""];
    item.submenu = [[NSMenu alloc] initWithTitle:title];
    return item.submenu;
}

static void installMenus(void) {
    NSMenu *bar = [[NSMenu alloc] initWithTitle:@""];
    NSMenu *application = addMenu(bar, appName);
    [application addItemWithTitle:@"Hide JLab Desktop" action:@selector(hide:) keyEquivalent:@"h"];
    [application addItem:NSMenuItem.separatorItem];
    [application addItemWithTitle:@"Quit JLab Desktop" action:@selector(terminate:) keyEquivalent:@"q"];

    NSMenu *edit = addMenu(bar, @"Edit");
    [edit addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
    NSMenuItem *redo = [edit addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"z"];
    redo.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagShift;
    [edit addItem:NSMenuItem.separatorItem];
    [edit addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];

    NSMenu *view = addMenu(bar, @"View");
    [view addItemWithTitle:@"Zoom Out" action:@selector(zoomOut:) keyEquivalent:@"-"].target = host;
    [view addItemWithTitle:@"Actual Size" action:@selector(actualSize:) keyEquivalent:@"0"].target = host;
    [view addItemWithTitle:@"Zoom In" action:@selector(zoomIn:) keyEquivalent:@"+"].target = host;
    [view addItem:NSMenuItem.separatorItem];
    NSMenuItem *fullScreen = [view addItemWithTitle:@"Toggle Full Screen"
                                            action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    fullScreen.keyEquivalentModifierMask = NSEventModifierFlagControl | NSEventModifierFlagCommand;
    [view addItemWithTitle:@"Chart Scripts…" action:@selector(showChartScripts:) keyEquivalent:@""].target = host;
    NSMenu *windows = addMenu(bar, @"Window");
    [windows addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [windows addItemWithTitle:@"Zoom" action:@selector(performZoom:) keyEquivalent:@""];
    [windows addItemWithTitle:@"Close Window" action:@selector(performClose:) keyEquivalent:@""];
    NSApp.mainMenu = bar;
    NSApp.windowsMenu = windows;
}

@implementation JLabApplication

- (NSArray<NSToolbarItemIdentifier> *)toolbarAllowedItemIdentifiers:(NSToolbar *)toolbar {
    return @[NSToolbarFlexibleSpaceItemIdentifier, zoomOutItem, actualSizeItem, zoomInItem];
}

- (NSArray<NSToolbarItemIdentifier> *)toolbarDefaultItemIdentifiers:(NSToolbar *)toolbar {
    return [self toolbarAllowedItemIdentifiers:toolbar];
}

- (NSToolbarItem *)toolbar:(NSToolbar *)toolbar itemForItemIdentifier:(NSToolbarItemIdentifier)identifier
 willBeInsertedIntoToolbar:(BOOL)flag {
    NSToolbarItem *item = [[NSToolbarItem alloc] initWithItemIdentifier:identifier];
    item.label = identifier;
    item.toolTip = identifier;
    item.autovalidates = NO;
    if ([identifier isEqualToString:zoomOutItem]) item.view = self.zoomOutButton;
    if ([identifier isEqualToString:actualSizeItem]) item.view = self.actualSizeButton;
    if ([identifier isEqualToString:zoomInItem]) item.view = self.zoomInButton;
    return item;
}

- (void)applyZoom {
    NSInteger percent = zoomLevels[self.zoomIndex];
    self.webView.pageZoom = percent / 100.0;
    self.zoomOutButton.enabled = self.zoomIndex > 0;
    self.zoomInButton.enabled = self.zoomIndex < zoomLevelCount - 1;
    self.actualSizeButton.title = [NSString stringWithFormat:@"%ld%%", (long)percent];
    self.actualSizeButton.accessibilityLabel = [NSString stringWithFormat:@"%@, %@", actualSizeItem, self.actualSizeButton.title];
}

- (void)installZoom:(NSDictionary *)saved {
    self.zoomIndex = actualSizeIndex;
    double percent = number(saved, @"zoom").doubleValue;
    for (NSInteger index = 0; index < zoomLevelCount; index++) {
        if (percent == zoomLevels[index]) {
            self.zoomIndex = index;
            break;
        }
    }
    NSImage *minus = [NSImage imageWithSystemSymbolName:@"minus" accessibilityDescription:zoomOutItem];
    NSImage *plus = [NSImage imageWithSystemSymbolName:@"plus" accessibilityDescription:zoomInItem];
    self.zoomOutButton = [NSButton buttonWithImage:minus target:self action:@selector(zoomOut:)];
    self.zoomInButton = [NSButton buttonWithImage:plus target:self action:@selector(zoomIn:)];
    // Reserve enough width for every preset before NSToolbar sizes the view.
    self.actualSizeButton = [NSButton buttonWithTitle:@"100%" target:self action:@selector(actualSize:)];
    self.zoomOutButton.accessibilityLabel = zoomOutItem;
    self.zoomInButton.accessibilityLabel = zoomInItem;
    self.zoomOutButton.toolTip = zoomOutItem;
    self.zoomInButton.toolTip = zoomInItem;
    self.actualSizeButton.toolTip = actualSizeItem;
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"JLab Desktop Toolbar"];
    toolbar.delegate = self;
    toolbar.displayMode = NSToolbarDisplayModeIconOnly;
    self.window.toolbar = toolbar;
    [self applyZoom];
}

- (void)zoomOut:(id)sender {
    if (self.zoomIndex > 0) self.zoomIndex--;
    [self applyZoom];
}

- (void)actualSize:(id)sender {
    self.zoomIndex = actualSizeIndex;
    [self applyZoom];
}

- (void)zoomIn:(id)sender {
    if (self.zoomIndex < zoomLevelCount - 1) self.zoomIndex++;
    [self applyZoom];
}

- (BOOL)validateMenuItem:(NSMenuItem *)item {
    if (item.action == @selector(showChartScripts:)) return self.webView != nil;
    if (!self.webView) return NO;
    if (item.action == @selector(zoomOut:)) return self.zoomOutButton.enabled;
    if (item.action == @selector(zoomIn:)) return self.zoomInButton.enabled;
    return YES;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [NSApp activateIgnoringOtherApps:YES];
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    if (self.window) [self.window performClose:nil];
    else [self finish];
    return NSTerminateCancel;
}

- (void)report:(NSString *)message fatal:(BOOL)fatal {
    if (!self.running) return;
    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = appName;
    alert.informativeText = message;
    if (self.window && !fatal) {
        [alert beginSheetModalForWindow:self.window completionHandler:nil];
    } else {
        if (fatal) self.failed = YES;
        [alert runModal];
        if (fatal) [self finish];
    }
}

- (NSRect)initialFrame {
    NSDictionary *saved = [self.options[@"Saved"] isKindOfClass:NSDictionary.class] ? self.options[@"Saved"] : @{};
    NSArray<NSScreen *> *screens = NSScreen.screens;
    NSScreen *primary = screens.firstObject;
    NSRect area = primary ? primary.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    NSNumber *x = number(saved, @"x"), *y = number(saved, @"y");
    NSPoint topLeft = NSMakePoint(x.doubleValue, NSMaxY(primary.frame) - y.doubleValue);
    BOOL restorePosition = NO;
    if ([self.options[@"RememberPosition"] boolValue] && x && y) {
        for (NSScreen *screen in screens) {
            // Electron stores coordinates from the top of the primary screen.
            if (NSPointInRect(NSMakePoint(topLeft.x, topLeft.y - 1), screen.frame)) {
                area = screen.visibleFrame;
                restorePosition = YES;
                break;
            }
        }
    }
    double width = [self.options[@"Width"] doubleValue], height = [self.options[@"Height"] doubleValue];
    if ([self.options[@"RememberSize"] boolValue]) {
        double savedWidth = number(saved, @"width").doubleValue, savedHeight = number(saved, @"height").doubleValue;
        if (savedWidth > 0) width = savedWidth;
        if (savedHeight > 0) height = savedHeight;
    }
    width = MIN(NSWidth(area), MAX(320, width));
    height = MIN(NSHeight(area), MAX(200, height));
    double left = restorePosition ? topLeft.x : NSMidX(area) - width / 2;
    double bottom = restorePosition ? topLeft.y - height : NSMidY(area) - height / 2;
    return NSMakeRect(MAX(NSMinX(area), MIN(left, NSMaxX(area) - width)),
                      MAX(NSMinY(area), MIN(bottom, NSMaxY(area) - height)), width, height);
}

- (void)rememberFrame {
    if (self.window && !self.window.zoomed && !self.fullScreen && !self.window.miniaturized)
        self.normalFrame = self.window.frame;
}

- (void)windowDidMove:(NSNotification *)notification { [self rememberFrame]; }
- (void)windowDidResize:(NSNotification *)notification { [self rememberFrame]; }
- (void)windowWillEnterFullScreen:(NSNotification *)notification {
    [self rememberFrame];
    self.fullScreen = YES;
}
- (void)windowDidExitFullScreen:(NSNotification *)notification {
    self.fullScreen = NO;
    [self rememberFrame];
}

- (void)saveState {
    if (!self.window) return;
    [self rememberFrame];
    NSRect frame = self.normalFrame;
    NSMutableDictionary *state = [NSMutableDictionary dictionary];
    state[@"zoom"] = @(zoomLevels[self.zoomIndex]);
    if ([self.options[@"RememberSize"] boolValue]) {
        state[@"width"] = @(lround(NSWidth(frame)));
        state[@"height"] = @(lround(NSHeight(frame)));
        state[@"maximized"] = @(!self.fullScreen && self.window.zoomed);
    }
    if ([self.options[@"RememberPosition"] boolValue]) {
        state[@"x"] = @(lround(NSMinX(frame)));
        state[@"y"] = @(lround(NSMaxY(NSScreen.screens.firstObject.frame) - NSMaxY(frame)));
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:state options:0 error:NULL];
    self.state = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
}

- (void)finish {
    if (!self.running) return;
    self.running = NO;
    [self saveState];
    if (NSApp.modalWindow) [NSApp abortModal];
    [self.chartPanel close];
    [self.webView stopLoading];
    [self.webView.configuration.userContentController removeAllScriptMessageHandlers];
    self.window.delegate = nil;
    [self.window close];
    [NSApp stop:nil];
    // Wake the AppKit event loop if stop was called from a dispatch block.
    [NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined location:NSZeroPoint
                                 modifierFlags:0 timestamp:0 windowNumber:0 context:nil
                                        subtype:0 data1:0 data2:0] atStart:NO];
}

- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (!self.committed) {
        [self finish];
        return NO;
    }
    if (self.closing) return NO;
    self.closing = YES;
    // WebKit has no public close probe on all supported SDKs. Ask the page's
    // beforeunload listeners, including Lab's legacy returnValue handlers.
    [self.webView evaluateJavaScript:
        @"(() => {"
         "  let changed = false;"
         "  const event = new Event('beforeunload', { cancelable: true });"
         "  Object.defineProperty(event, 'returnValue', { get: () => '', set: () => { changed = true; } });"
         "  return !window.dispatchEvent(event) || changed;"
         "})()"
                 completionHandler:^(id result, NSError *error) {
        if (!self.running) return;
        if (!error && [result isKindOfClass:NSNumber.class] && ![result boolValue]) {
            [self finish];
            return;
        }
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"Leave JupyterLab?";
        alert.informativeText = @"Unsaved changes may be lost.";
        [alert addButtonWithTitle:@"Stay"].keyEquivalent = @"\r";
        [alert addButtonWithTitle:@"Leave"].keyEquivalent = @"";
        [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
            self.closing = NO;
            if (response == NSAlertSecondButtonReturn) [self finish];
        }];
    }];
    return NO;
}

- (void)open:(NSDictionary *)options charts:(NSString *)charts {
    if (!self.running) return;
    self.options = options;
    NSURL *url = [NSURL URLWithString:options[@"URL"]];
    NSURLComponents *components = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
    components.path = @"";
    components.query = nil;
    components.fragment = nil;
    self.origin = components.string;

    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    configuration.applicationNameForUserAgent = @"JLabDesktop/1 Native";
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    configuration.preferences.fraudulentWebsiteWarningEnabled = NO;

    WKUserContentController *scripts = configuration.userContentController;
    // Standalone Jupyter servers can embed a token in their page config even
    // after cookie authentication. Clear it before the deferred Lab bundle.
    NSString *cookieAuth = @"(() => {"
        "const clearToken = () => {"
          "const config = document.getElementById('jupyter-config-data');"
          "if (!config || config.type !== 'application/json') return;"
          "try {"
            "const data = JSON.parse(config.textContent);"
            "observer.disconnect();"
            "data.token = ''; data.appendToken = false;"
            "config.textContent = JSON.stringify(data);"
          "} catch {}"
        "};"
        "const observer = new MutationObserver(clearToken);"
        "observer.observe(document, {subtree: true, childList: true, characterData: true});"
        "document.addEventListener('DOMContentLoaded', () => observer.disconnect(), {once: true});"
        "clearToken();"
    "})()";
    [scripts addUserScript:[[WKUserScript alloc] initWithSource:cookieAuth
             injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    if (charts.length) {
        self.detectedChartBundles = [NSMutableDictionary dictionary];
        self.unsupportedChartURLs = [NSMutableDictionary dictionary];
        [scripts addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"chartScripts"];
        [scripts addUserScript:[[WKUserScript alloc] initWithSource:charts
                 injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    }
    if (![options[@"Spellcheck"] boolValue]) {
        NSString *source = @"(() => { const disable = () => {"
            "if (document.documentElement) document.documentElement.spellcheck = false;"
            "else document.addEventListener('DOMContentLoaded', disable, {once: true});"
            "}; disable(); })()";
        [scripts addUserScript:[[WKUserScript alloc] initWithSource:source
                 injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO]];
    }
    if ([options[@"LocalRoot"] length]) {
        [scripts addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"openLocalHTML"];
        NSString *source = @"Object.defineProperty(window, 'jlabDesktop', {"
            "value: Object.freeze({openLocalHTML: path => window.webkit.messageHandlers.openLocalHTML.postMessage(path)})"
            "});";
        [scripts addUserScript:[[WKUserScript alloc] initWithSource:source
                 injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    }

    WKContentRuleListStore *store = WKContentRuleListStore.defaultStore;
    NSString *identifier = [@"JLabDesktop-" stringByAppendingString:NSUUID.UUID.UUIDString];
    [store compileContentRuleListForIdentifier:identifier encodedContentRuleList:options[@"Rules"]
                            completionHandler:^(WKContentRuleList *rules, NSError *error) {
        if (rules) {
            if (self.running && !error) [scripts addContentRuleList:rules];
            // WebKit invokes the removal callback even when cleanup succeeds.
            [store removeContentRuleListForIdentifier:identifier completionHandler:^(NSError *removalError) {
                (void)removalError;
            }];
        }
        if (!self.running) return;
        if (!rules || error) {
            [self report:@"Unable to install WebKit's network policy." fatal:YES];
            return;
        }

        NSMutableArray<NSHTTPCookie *> *cookies = [NSMutableArray array];
        NSArray *headers = [options[@"Cookies"] isKindOfClass:NSArray.class] ? options[@"Cookies"] : @[];
        for (NSString *header in headers) {
            for (NSHTTPCookie *cookie in [NSHTTPCookie cookiesWithResponseHeaderFields:@{@"Set-Cookie": header} forURL:url]) {
                NSString *domain = [cookie.domain hasPrefix:@"."] ? [cookie.domain substringFromIndex:1] : cookie.domain;
                if ([domain caseInsensitiveCompare:url.host] == NSOrderedSame ||
                    [[NSString stringWithFormat:@"[%@]", domain] caseInsensitiveCompare:url.host] == NSOrderedSame) [cookies addObject:cookie];
            }
        }
        if (headers.count && !cookies.count) {
            [self report:@"WebKit could not import the Jupyter login cookies." fatal:YES];
            return;
        }
        WKHTTPCookieStore *cookieStore = configuration.websiteDataStore.httpCookieStore;
        dispatch_group_t pending = dispatch_group_create();
        for (NSHTTPCookie *cookie in cookies) {
            dispatch_group_enter(pending);
            [cookieStore setCookie:cookie completionHandler:^{ dispatch_group_leave(pending); }];
        }
        dispatch_group_notify(pending, dispatch_get_main_queue(), ^{
            if (!self.running) return;
            NSRect frame = [self initialFrame];
            self.normalFrame = frame;
            NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
            self.window = [[NSWindow alloc] initWithContentRect:NSZeroRect styleMask:style
                                                      backing:NSBackingStoreBuffered defer:NO];
            self.window.title = appName;
            self.window.releasedWhenClosed = NO;
            self.window.minSize = NSMakeSize(320, 200);
            self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
            [self.window setFrame:frame display:NO];
            self.window.delegate = self;
            self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:configuration];
            if (@available(macOS 13.3, *)) self.webView.inspectable = [options[@"Devtools"] boolValue];
            self.webView.allowsLinkPreview = NO;
            self.webView.navigationDelegate = self;
            self.webView.UIDelegate = self;
            self.window.contentView = self.webView;
            NSDictionary *saved = [options[@"Saved"] isKindOfClass:NSDictionary.class] ? options[@"Saved"] : @{};
            [self installZoom:saved];
            // Attaching a toolbar must not change the restored outer frame.
            [self.window setFrame:frame display:NO];
            if ([options[@"RememberSize"] boolValue] && number(saved, @"maximized").boolValue)
                [self.window zoom:nil];
            [self.window makeKeyAndOrderFront:nil];
            [self.window makeFirstResponder:self.webView];
            [NSApp activateIgnoringOtherApps:YES];
            [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
        });
    }];
}

- (BOOL)allows:(NSURL *)url {
    return url && self.origin && jlab_allowed_navigation((char *)url.absoluteString.UTF8String,
                                                          (char *)self.origin.UTF8String);
}

- (BOOL)allowsOrigin:(WKSecurityOrigin *)origin {
    if (!origin) return NO;
    NSURLComponents *target = [NSURLComponents componentsWithString:self.origin];
    NSInteger defaultPort = [target.scheme isEqualToString:@"https"] ? 443 : 80;
    NSInteger port = origin.port ?: defaultPort;
    NSString *hostName = origin.host;
    if ([hostName hasPrefix:@"["] && [hostName hasSuffix:@"]"])
        hostName = [hostName substringWithRange:NSMakeRange(1, hostName.length - 2)];
    return [target.scheme isEqualToString:origin.protocol] &&
        [target.host caseInsensitiveCompare:hostName] == NSOrderedSame &&
        port == (target.port ? target.port.integerValue : defaultPort);
}

- (BOOL)allowsDownload:(NSURL *)url {
    if ([self allows:url]) return YES;
    if ([url.scheme isEqualToString:@"blob"]) {
        NSURL *embedded = [NSURL URLWithString:[url.absoluteString substringFromIndex:5]];
        return [self allows:embedded];
    }
    return [url.scheme isEqualToString:@"data"];
}

- (BOOL)allowsEmbeddedDocument:(NSURL *)url {
    NSString *address = url.absoluteString;
    return [address isEqualToString:@"about:blank"] || [address isEqualToString:@"about:srcdoc"] ||
        [self allowsDownload:url];
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    if (action.shouldPerformDownload && action.sourceFrame.mainFrame &&
        [self allowsOrigin:action.sourceFrame.securityOrigin] && [self allowsDownload:action.request.URL]) {
        decide(WKNavigationActionPolicyDownload);
    } else if (action.targetFrame && ([self allows:action.request.URL] ||
               (!action.targetFrame.mainFrame && [self allowsOrigin:action.sourceFrame.securityOrigin] &&
                [self allowsEmbeddedDocument:action.request.URL]))) {
        decide(WKNavigationActionPolicyAllow);
    } else {
        decide(WKNavigationActionPolicyCancel);
    }
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    if (![self allows:response.response.URL]) {
        decide(!response.forMainFrame && [self allowsEmbeddedDocument:response.response.URL]
               ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
        return;
    }
    NSHTTPURLResponse *http = [response.response isKindOfClass:NSHTTPURLResponse.class] ? (id)response.response : nil;
    NSString *disposition = [[http valueForHTTPHeaderField:@"Content-Disposition"] lowercaseString];
    decide(!response.canShowMIMEType || [disposition hasPrefix:@"attachment"]
           ? WKNavigationResponsePolicyDownload : WKNavigationResponsePolicyAllow);
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
  forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    return nil;
}

- (void)webView:(WKWebView *)view didReceiveServerRedirectForProvisionalNavigation:(WKNavigation *)navigation {
    if (view.URL && ![self allows:view.URL]) [view stopLoading];
}

- (void)webView:(WKWebView *)view didCommitNavigation:(WKNavigation *)navigation {
    self.committed = YES;
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) return;
    [self report:@"Unable to connect to Jupyter. Check the server URL and TLS trust." fatal:!self.committed];
}
- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self webView:view didFailProvisionalNavigation:navigation withError:error];
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    [self report:@"The WebKit content process stopped." fatal:YES];
}

- (void)webView:(WKWebView *)view runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))complete {
    if (!frame.mainFrame || ![self allowsOrigin:frame.securityOrigin]) {
        complete(nil);
        return;
    }
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.canChooseFiles = YES;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
        complete(response == NSModalResponseOK ? panel.URLs : nil);
    }];
}

- (void)webView:(WKWebView *)view runJavaScriptAlertPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))complete {
    if (![self allowsOrigin:frame.securityOrigin]) {
        complete();
        return;
    }
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"JupyterLab";
    alert.informativeText = message;
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) { complete(); }];
}

- (void)webView:(WKWebView *)view runJavaScriptConfirmPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))complete {
    if (![self allowsOrigin:frame.securityOrigin]) {
        complete(NO);
        return;
    }
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"JupyterLab";
    alert.informativeText = message;
    [alert addButtonWithTitle:@"OK"];
    [alert addButtonWithTitle:@"Cancel"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
        complete(response == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)view navigationAction:(WKNavigationAction *)action didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)webView:(WKWebView *)view navigationResponse:(WKNavigationResponse *)response didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)download:(WKDownload *)download willPerformHTTPRedirection:(NSHTTPURLResponse *)response
      newRequest:(NSURLRequest *)request decisionHandler:(void (^)(WKDownloadRedirectPolicy))decide {
    decide([self allows:request.URL] ? WKDownloadRedirectPolicyAllow : WKDownloadRedirectPolicyCancel);
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
suggestedFilename:(NSString *)filename completionHandler:(void (^)(NSURL *))complete {
    if (![self allowsDownload:response.URL]) {
        complete(nil);
        return;
    }
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = filename.lastPathComponent;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse choice) {
        complete(choice == NSModalResponseOK ? panel.URL : nil);
    }];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resumeData {
    if (![error.domain isEqualToString:NSURLErrorDomain] || error.code != NSURLErrorCancelled)
        [self report:@"Unable to download the selected file." fatal:NO];
}

- (BOOL)isLabPage:(NSURL *)url {
    NSString *lab = self.options[@"LabPath"];
    if (![self allows:url] || !lab.length) return NO;
    NSString *path = url.path;
    return [path isEqualToString:lab] || [path isEqualToString:[lab stringByAppendingString:@"/"]] ||
        [path isEqualToString:[lab stringByAppendingString:@"/tree"]] ||
        [path hasPrefix:[lab stringByAppendingString:@"/tree/"]] ||
        [path isEqualToString:[lab stringByAppendingString:@"/workspaces"]] ||
        [path hasPrefix:[lab stringByAppendingString:@"/workspaces/"]];
}

- (void)renderChartScripts {
    if (!self.chartPanel) return;
    NSDictionary *settings = self.chartSettings;
    BOOL enabled = [settings[@"enabled"] boolValue];
    NSStackView *body = self.chartPanelBody;
    for (NSView *view in body.arrangedSubviews.copy) {
        [body removeArrangedSubview:view];
        [view removeFromSuperview];
    }

    NSButton *mode = [NSButton checkboxWithTitle:@"Use approved CDN chart scripts"
                                         target:self action:@selector(toggleChartScripts:)];
    mode.state = enabled ? NSControlStateValueOn : NSControlStateValueOff;
    mode.enabled = settings[@"bundles"] != nil && settings[@"bundles"] != NSNull.null && !self.chartSettingsBusy;
    [body addArrangedSubview:mode];
    addChartLabel(body, @"Approvals apply across projects. Script changes take effect the next time you launch JLab Desktop.");
    if (self.chartSettingsBusy) addChartLabel(body, @"Updating chart scripts…");
    if (settings[@"error"]) addChartLabel(body, settings[@"error"]);

    NSArray *bundles = [settings[@"bundles"] isKindOfClass:NSArray.class] ? settings[@"bundles"] : @[];
    NSArray *active = [self.options[@"ActiveChartScripts"] isKindOfClass:NSArray.class]
        ? self.options[@"ActiveChartScripts"] : @[];
    BOOL hasRows = NO;
    for (NSDictionary *bundle in bundles) {
        NSString *identifier = bundle[@"id"];
        NSOrderedSet *urls = self.detectedChartBundles[identifier];
        BOOL approved = [bundle[@"approved"] boolValue], cached = [bundle[@"cached"] boolValue];
        BOOL inUse = [active containsObject:identifier];
        if (!urls.count && !approved && !inUse) continue;
        hasRows = YES;
        addChartLabel(body, bundle[@"title"]).font = [NSFont boldSystemFontOfSize:NSFont.systemFontSize];
        for (NSString *url in urls) addChartLabel(body, url);

        NSString *current = inUse ? @"Approved CDN runtime for this launch" : @"Bundled runtime for this launch";
        NSString *next;
        if (approved && !cached) next = @"Approved · verified scripts unavailable";
        else if (approved && !enabled) next = @"Approved · CDN mode off";
        else if (approved) next = @"Approved";
        else if (inUse && !urls.count) next = @"Approval revoked";
        else next = @"Eligible for approval";
        addChartLabel(body, [NSString stringWithFormat:@"%@ · %@", current, next]).textColor = NSColor.secondaryLabelColor;

        NSStackView *actions = [NSStackView stackViewWithViews:@[]];
        actions.orientation = NSUserInterfaceLayoutOrientationHorizontal;
        if (approved) {
            if (!cached) {
                [actions addArrangedSubview:[self chartButton:@"Retry Download" action:@selector(retryChartScript:)
                                                   identifier:identifier enabled:enabled]];
            }
            [actions addArrangedSubview:[self chartButton:@"Revoke" action:@selector(revokeChartScript:)
                                               identifier:identifier enabled:YES]];
        } else if (urls.count) {
            [actions addArrangedSubview:[self chartButton:@"Allow…" action:@selector(allowChartScript:)
                                               identifier:identifier enabled:enabled]];
        }
        if (actions.arrangedSubviews.count) [body addArrangedSubview:actions];
    }
    for (NSString *url in [self.unsupportedChartURLs.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
        hasRows = YES;
        addChartLabel(body, url);
        addChartLabel(body, self.unsupportedChartURLs[url].boolValue
            ? @"Unsupported version · using bundled runtime" : @"Unsupported").textColor = NSColor.secondaryLabelColor;
    }
    if (!hasRows && !self.chartSettingsBusy) addChartLabel(body, @"No external chart scripts detected in trusted notebook output.");
}

- (NSButton *)chartButton:(NSString *)title action:(SEL)action identifier:(NSString *)identifier enabled:(BOOL)enabled {
    NSButton *button = [NSButton buttonWithTitle:title target:self action:action];
    button.identifier = identifier;
    button.enabled = enabled && !self.chartSettingsBusy;
    return button;
}

- (void)updateChartSettings:(NSString *)action identifier:(NSString *)identifier {
    if (self.chartSettingsBusy) return;
    self.chartSettingsBusy = YES;
    [self renderChartScripts];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char *result = jlab_chart_settings((char *)action.UTF8String, (char *)identifier.UTF8String);
        NSData *data = [NSData dataWithBytes:result length:strlen(result)];
        free(result);
        NSDictionary *settings = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!self.running) return;
            self.chartSettings = settings;
            self.chartSettingsBusy = NO;
            [self renderChartScripts];
        });
    });
}

- (void)toggleChartScripts:(NSButton *)sender {
    [self updateChartSettings:sender.state == NSControlStateValueOn ? @"enable" : @"disable" identifier:@""];
}

- (void)allowChartScript:(NSButton *)sender {
    NSString *identifier = sender.identifier;
    for (NSDictionary *bundle in self.chartSettings[@"bundles"]) {
        if (![bundle[@"id"] isEqualToString:identifier]) continue;
        NSMutableArray *urls = [NSMutableArray array];
        for (NSDictionary *file in bundle[@"files"]) [urls addObject:file[@"url"]];
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = [NSString stringWithFormat:@"Allow %@?", bundle[@"title"]];
        alert.informativeText = [urls componentsJoinedByString:@"\n"];
        [alert addButtonWithTitle:@"Cancel"];
        [alert addButtonWithTitle:@"Allow"].keyEquivalent = @"";
        [alert beginSheetModalForWindow:self.chartPanel completionHandler:^(NSModalResponse response) {
            if (response == NSAlertSecondButtonReturn) [self updateChartSettings:@"allow" identifier:identifier];
        }];
        break;
    }
}

- (void)retryChartScript:(NSButton *)sender {
    [self updateChartSettings:@"retry" identifier:sender.identifier];
}

- (void)revokeChartScript:(NSButton *)sender {
    [self updateChartSettings:@"revoke" identifier:sender.identifier];
}

- (void)showChartScripts:(id)sender {
    if (!self.chartPanel) {
        NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
            NSWindowStyleMaskResizable | NSWindowStyleMaskUtilityWindow;
        self.chartPanel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 670, 470) styleMask:style
                                                         backing:NSBackingStoreBuffered defer:NO];
        self.chartPanel.releasedWhenClosed = NO;
        self.chartPanel.title = @"Chart Scripts";
        self.chartPanel.minSize = NSMakeSize(420, 290);
        [self.chartPanel center];

        NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:self.chartPanel.contentView.bounds];
        scroll.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        scroll.hasVerticalScroller = YES;
        self.chartPanel.contentView = scroll;
        NSView *document = [[JLabChartList alloc] init];
        document.translatesAutoresizingMaskIntoConstraints = NO;
        scroll.documentView = document;

        NSStackView *body = [NSStackView stackViewWithViews:@[]];
        body.translatesAutoresizingMaskIntoConstraints = NO;
        body.orientation = NSUserInterfaceLayoutOrientationVertical;
        body.alignment = NSLayoutAttributeLeading;
        body.spacing = 8;
        [document addSubview:body];
        [NSLayoutConstraint activateConstraints:@[
            [document.topAnchor constraintEqualToAnchor:scroll.contentView.topAnchor],
            [document.leadingAnchor constraintEqualToAnchor:scroll.contentView.leadingAnchor],
            [document.widthAnchor constraintEqualToAnchor:scroll.contentView.widthAnchor],
            [document.topAnchor constraintEqualToAnchor:body.topAnchor constant:-18],
            [document.bottomAnchor constraintEqualToAnchor:body.bottomAnchor constant:18],
            [body.leadingAnchor constraintEqualToAnchor:document.leadingAnchor constant:18],
            [body.trailingAnchor constraintEqualToAnchor:document.trailingAnchor constant:-18],
        ]];
        self.chartPanelBody = body;
    }
    [self updateChartSettings:@"" identifier:@""];
    [self.chartPanel makeKeyAndOrderFront:nil];
}

- (void)recordChartScripts:(id)body {
    if (![body isKindOfClass:NSDictionary.class]) return;
    NSDictionary *message = body;
    NSArray *urls = message[@"urls"];
    NSString *identifier = message[@"id"];
    if (![urls isKindOfClass:NSArray.class] || urls.count > 3 ||
        ![identifier isKindOfClass:NSString.class] || identifier.length > 64 ||
        self.chartReports >= 256) return;

    NSMutableOrderedSet *detected = self.detectedChartBundles[identifier];
    if (identifier.length && !detected) {
        detected = [NSMutableOrderedSet orderedSet];
        self.detectedChartBundles[identifier] = detected;
    }
    self.chartReports++;
    for (id entry in urls) {
        if (![entry isKindOfClass:NSString.class] || [entry length] > 2048) continue;
        NSURLComponents *url = [NSURLComponents componentsWithString:entry];
        if (!url.host.length || !([url.scheme isEqualToString:@"https"] || [url.scheme isEqualToString:@"http"])) continue;
        url.user = nil;
        url.password = nil;
        url.query = nil;
        url.fragment = nil;
        if (!url.string) continue;
        if (detected) [detected addObject:url.string];
        else self.unsupportedChartURLs[url.string] = @([number(message, @"bundled") boolValue]);
    }
    if (self.chartPanel.isVisible) [self renderChartScripts];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if ([message.name isEqualToString:@"chartScripts"]) {
        if (message.webView == self.webView && message.frameInfo.mainFrame &&
            [self allowsOrigin:message.frameInfo.securityOrigin] &&
            [self isLabPage:message.frameInfo.request.URL] && [self isLabPage:self.webView.URL]) {
            [self recordChartScripts:message.body];
        }
        reply(nil, nil);
        return;
    }
    NSString *root = self.options[@"LocalRoot"];
    if (![message.name isEqualToString:@"openLocalHTML"] || !root.length ||
        message.webView != self.webView || !message.frameInfo.mainFrame ||
        ![self allowsOrigin:message.frameInfo.securityOrigin] ||
        ![self isLabPage:message.frameInfo.request.URL] || ![self isLabPage:self.webView.URL]) {
        reply(@"Local HTML files can only be opened from JupyterLab.", nil);
        return;
    }
    if (![message.body isKindOfClass:NSString.class]) {
        reply(@"Expected a project-relative HTML file path.", nil);
        return;
    }
    NSString *path = message.body;
    if ([path rangeOfString:[NSString stringWithFormat:@"%C", (unichar)0]].location != NSNotFound) {
        reply(@"Expected a project-relative HTML file path.", nil);
        return;
    }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char *file = jlab_local_html((char *)root.UTF8String, (char *)path.UTF8String);
        NSString *resolved = file ? [NSString stringWithUTF8String:file] : nil;
        free(file);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!resolved || !self.running || ![self isLabPage:self.webView.URL]) {
                reply(@"Unable to open an HTML file from the local project.", nil);
                return;
            }
            NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
            NSURL *browser = [workspace URLForApplicationToOpenURL:[NSURL URLWithString:@"https://localhost/"]];
            if (!browser) {
                reply(@"Unable to find the default web browser.", nil);
                return;
            }
            [workspace openURLs:@[[NSURL fileURLWithPath:resolved]] withApplicationAtURL:browser
                  configuration:NSWorkspaceOpenConfiguration.configuration
              completionHandler:^(NSRunningApplication *app, NSError *error) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    reply(error ? @"Unable to open the HTML file in the default browser." : nil, nil);
                });
            }];
        });
    });
}
@end

char *jlab_run_app(int *failed, const void *icon, size_t icon_size) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSProcessInfo.processInfo.processName = appName;
        NSImage *dockIcon = [[NSImage alloc] initWithData:[NSData dataWithBytes:icon length:icon_size]];
        if (dockIcon) NSApp.applicationIconImage = dockIcon;
        host = [[JLabApplication alloc] init];
        installMenus();
        host.running = YES;
        NSApp.delegate = host;
        [NSApp run];
        *failed = host.failed;
        char *state = host.state ? strdup(host.state.UTF8String) : NULL;
        NSApp.delegate = nil;
        host = nil;
        return state;
    }
}

void jlab_show_window(const char *options, const char *charts) {
    @autoreleasepool {
        NSData *data = [NSData dataWithBytes:options length:strlen(options)];
        NSString *source = charts ? [NSString stringWithUTF8String:charts] : nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSDictionary *values = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
            if (values) [host open:values charts:source];
            else [host report:@"Unable to prepare the desktop window." fatal:YES];
        });
    }
}

void jlab_show_error(const char *message, int fatal) {
    @autoreleasepool {
        NSString *text = [NSString stringWithUTF8String:message];
        dispatch_async(dispatch_get_main_queue(), ^{ [host report:text fatal:fatal != 0]; });
    }
}

void jlab_stop_app(void) {
    dispatch_async(dispatch_get_main_queue(), ^{ [host finish]; });
}
