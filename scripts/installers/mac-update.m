// Electron launches this signed helper after Clockstitch has shut down.
// Exchange the two bundles on the same volume so there is never a gap at
// the installed path. Keep the old bundle until the new version reports a
// healthy start. Restore it if the new one is refused or exits before that,
// unless the new version has already upgraded the database.
#import <Foundation/Foundation.h>
#include <errno.h>
#include <sqlite3.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>

// The first launch of a new build can take minutes on an older Mac.
static const NSTimeInterval startLimit = 600;

static NSTask *launch(NSArray<NSString *> *arguments) {
  NSTask *open = [NSTask new];
  open.executableURL = [NSURL fileURLWithPath:@"/usr/bin/open"];
  open.arguments = arguments;
  return [open launchAndReturnError:NULL] ? open : nil;
}

static void reopen(NSString *app, BOOL restored) {
  NSArray *arguments = @[@"-n", app, @"--args", @"--update-failed"];
  if (restored) arguments = [arguments arrayByAddingObject:@"--update-restored"];
  [launch(arguments) waitUntilExit];
}

static BOOL reported(NSString *marker) {
  struct stat st;
  return lstat(marker.fileSystemRepresentation, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == getuid();
}

typedef enum { SchemaUnknown, SchemaSupported, SchemaNewer } Schema;

// Without a write-ahead log, the file header holds the version. SQLite cannot open
// such a database read-only here, since it would have to create the shared index.
static Schema headerSchema(const char *database, int supported) {
  unsigned char header[64];
  FILE *file = fopen(database, "rb");
  if (!file) return SchemaUnknown;
  size_t size = fread(header, 1, sizeof header, file);
  fclose(file);
  if (size != sizeof header || memcmp(header, "SQLite format 3", 16) != 0) return SchemaUnknown;
  unsigned version = (unsigned)header[60] << 24 | header[61] << 16 | header[62] << 8 | header[63];
  return version > (unsigned)supported ? SchemaNewer : SchemaSupported;
}

// Clockstitch refuses a database from a newer version. After a crash the upgrade
// can still be in the write-ahead log, so let SQLite read that.
static Schema schema(const char *database, int supported) {
  struct stat st;
  if (lstat(database, &st) != 0) return errno == ENOENT ? SchemaSupported : SchemaUnknown;
  if (st.st_size == 0) return SchemaSupported;
  NSString *log = [[NSString stringWithUTF8String:database] stringByAppendingString:@"-wal"];
  if (lstat(log.fileSystemRepresentation, &st) != 0)
    return errno == ENOENT ? headerSchema(database, supported) : SchemaUnknown;
  if (st.st_size == 0) return headerSchema(database, supported);
  Schema result = SchemaUnknown;
  sqlite3 *db = NULL;
  sqlite3_stmt *query = NULL;
  if (sqlite3_open_v2(database, &db, SQLITE_OPEN_READONLY, NULL) == SQLITE_OK) {
    sqlite3_busy_timeout(db, 5000);
    if (sqlite3_prepare_v2(db, "PRAGMA user_version", -1, &query, NULL) == SQLITE_OK &&
        sqlite3_step(query) == SQLITE_ROW)
      result = sqlite3_column_int(query, 0) > supported ? SchemaNewer : SchemaSupported;
  }
  sqlite3_finalize(query);
  sqlite3_close(db);
  return result;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    // The staged folder, then the profile's database and the newest schema this version opens.
    if (argc != 2 && argc != 4) return 1;
    umask(077);
    NSString *name = [NSString stringWithUTF8String:argv[1]];
    if ([name rangeOfString:@"^\\.clockstitch-update-[a-zA-Z0-9]{6}$"
                    options:NSRegularExpressionSearch].location == NSNotFound) return 1;
    // Derive the destination from this helper, never from a download or argument.
    NSString *app = [[NSString stringWithUTF8String:argv[0]] stringByResolvingSymlinksInPath];
    for (int i = 0; i < 3; ++i) app = app.stringByDeletingLastPathComponent;
    if (![app.lastPathComponent isEqualToString:@"Clockstitch.app"]) return 1;
    NSString *stage = [app.stringByDeletingLastPathComponent stringByAppendingPathComponent:name];
    NSString *next = [stage stringByAppendingPathComponent:@"Clockstitch.app"];
    NSString *marker = [stage stringByAppendingPathComponent:@"started"];
    NSFileManager *files = NSFileManager.defaultManager;
    struct stat st;
    if (lstat(stage.fileSystemRepresentation, &st) != 0 || !S_ISDIR(st.st_mode) ||
        st.st_uid != getuid() || (st.st_mode & 077) != 0 ||
        lstat(next.fileSystemRepresentation, &st) != 0 || !S_ISDIR(st.st_mode)) {
      reopen(app, NO);
      return 1;
    }
    const char *current = app.fileSystemRepresentation, *candidate = next.fileSystemRepresentation;
    BOOL swapped = renamex_np(current, candidate, RENAME_SWAP) == 0;
    BOOL started = NO;
    if (swapped) {
      // With -W, open stays until the new version exits.
      NSString *origin = [@"--updated-from=" stringByAppendingString:name];
      NSTask *open = launch(@[@"-n", @"-W", app, @"--args", origin]);
      // Time asleep does not count.
      NSTimeInterval limit = NSProcessInfo.processInfo.systemUptime + startLimit;
      while (open.running && !reported(marker) && NSProcessInfo.processInfo.systemUptime < limit)
        usleep(100000);
      BOOL running = open.running;
      BOOL refused = !open || (!running && open.terminationStatus != 0);
      if (running) [open terminate]; // Stops waiting. The app is a separate process.
      started = reported(marker);
      // Never end a process that may be in use or in the middle of a recovery.
      // Leave the old bundle for a later healthy start to remove.
      if (!started && running) return 1;
      Schema found = argc == 4 ? schema(argv[2], atoi(argv[3])) : SchemaUnknown;
      if (!started && found != SchemaSupported && !(refused && found == SchemaUnknown)) {
        CFUserNotificationDisplayNotice(
            0, kCFUserNotificationStopAlertLevel, NULL, NULL, NULL,
            CFSTR("Clockstitch did not finish starting"),
            CFSTR("The update is installed. Your projects, time entries and backups are still on this Mac. "
                  "Open Clockstitch again. If it does not open, download the latest version from "
                  "github.com/clockstitch/clockstitch/releases."),
            CFSTR("OK"));
        return 1;
      }
      if (!started && renamex_np(current, candidate, RENAME_SWAP) != 0) return 1;
    }
    if (!started) reopen(app, swapped);
    [files removeItemAtPath:next error:NULL];
    unlink(marker.fileSystemRepresentation);
    rmdir(stage.fileSystemRepresentation);
    return started ? 0 : 1;
  }
}
