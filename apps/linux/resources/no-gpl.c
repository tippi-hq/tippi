/*
 * Stands in for the GPL libraries that others in the AppImage link, because GPL code can't ship
 * with tippi. The app uses none of them: GNU Readline is for GJS's interactive prompt, JBIG-KIT for
 * fax images inside TIFF files, and LZO for a debugging format of Cairo's. Built once under each
 * name; whatever does call one gets an error.
 */
#include <stddef.h>

#define FAILED (-1)

int rl_end = 0;
char *readline(const char *prompt) { (void)prompt; return NULL; }
void add_history(const char *line) { (void)line; }

void jbg_dec_init(void *state) { (void)state; }
int jbg_dec_in(void *state, unsigned char *data, size_t length, size_t *used) {
  (void)state; (void)data; (void)length;
  if (used) *used = 0;
  return FAILED;
}
unsigned char *jbg_dec_getimage(const void *state, int plane) { (void)state; (void)plane; return NULL; }
long jbg_dec_getsize(const void *state) { (void)state; return 0; }
void jbg_dec_free(void *state) { (void)state; }
void jbg_enc_init() {}
void jbg_enc_out(void *state) { (void)state; }
void jbg_enc_free(void *state) { (void)state; }
int jbg_newlen(unsigned char *data, size_t length) { (void)data; (void)length; return FAILED; }
const char *jbg_strerror(int code) { (void)code; return "JBIG isn't supported"; }

int lzo2a_decompress() { return FAILED; }
int lzo2a_999_compress() { return FAILED; }
