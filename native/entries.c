// Node's opendir takes a path, not a descriptor. Enumerate the directory
// Wu already opened, without resolving its name again after a rename.
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    char *end;
    long limit = strtol(argv[1], &end, 10);
    if (*end || limit < 1 || limit > 4096) return 1;
    DIR *dir = fdopendir(3);
    if (!dir) return 1;

    int status = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) {
            if (errno) status = 1;
            break;
        }
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        if (limit-- == 0) {
            status = 2; // More entries, not an I/O error.
            break;
        }
        // NUL is the only byte forbidden in a filename besides '/'. Even
        // skipped entries consume one record from the traversal budget.
        int kind = entry->d_type == DT_DIR ? 'd' : entry->d_type == DT_REG ? 'f' : '-';
        if (entry->d_type == DT_UNKNOWN) {
            // Some filesystems do not populate d_type. Resolve metadata by
            // name on the already-open directory without following links.
            struct stat info;
            if (fstatat(dirfd(dir), entry->d_name, &info, AT_SYMLINK_NOFOLLOW) == 0)
                kind = S_ISDIR(info.st_mode) ? 'd' : S_ISREG(info.st_mode) ? 'f' : '-';
            else
                kind = '?'; // Unknown metadata makes the search result partial.
        }
        if (putchar(kind) == EOF || fputs(entry->d_name, stdout) == EOF || putchar(0) == EOF) {
            status = 1;
            break;
        }
    }
    if (closedir(dir) || fflush(stdout)) return 1;
    return status;
}
