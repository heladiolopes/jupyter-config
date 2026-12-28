#ifndef JLAB_DESKTOP_MAC_H
#define JLAB_DESKTOP_MAC_H

#include <stddef.h>

// The caller frees returned strings with free(). Asynchronous functions copy
// their string inputs before returning. There are no retained Go pointers.
char *jlab_parse_toml(const char *parser, const char *source);
char *jlab_run_app(int *failed, const void *icon, size_t icon_size);
void jlab_show_window(const char *options, const char *charts);
void jlab_show_error(const char *message, int fatal);
void jlab_stop_app(void);

#endif
