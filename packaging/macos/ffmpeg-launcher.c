#include <limits.h>
#include <mach-o/dyld.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char *argv[]) {
    char executable[PATH_MAX];
    char bundled[PATH_MAX];
    uint32_t capacity = sizeof(executable);
    if (_NSGetExecutablePath(executable, &capacity) || !realpath(executable, bundled)) {
        fputs("Cannot locate the bundled FFmpeg.\n", stderr);
        return 1;
    }
    char *name = strrchr(bundled, '/') + 1;
    if (strlcpy(name, "ffmpeg-bin", sizeof(bundled) - (name - bundled)) >= sizeof(bundled) - (name - bundled)) {
        return 1;
    }
    // FFmpeg 9 removed the earlier spelling for loading a filter graph from a file.
    for (int index = 1; index < argc; index++) {
        if (strcmp(argv[index], "-filter_complex_script") == 0) {
            argv[index++] = "-/filter_complex";
        }
    }
    execv(bundled, argv);
    perror(bundled);
    return 1;
}
