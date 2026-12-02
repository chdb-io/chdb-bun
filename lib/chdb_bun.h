#pragma once

#include <stdint.h>

char *Query(const char *query, const char *format);
char *QuerySession(const char *query, const char *format, const char *path);
void CloseSession(const char *path);
void CloseConnection(void);
void Shutdown(void);

// Scalar functions written in JavaScript; see chdb_bun.c.
int32_t NewOwner(void);
char *CreateScalarFunction(int32_t owner, int32_t id, const char *path,
                           const char *name, const char *types, int32_t argc,
                           const char *return_type, uint32_t flags,
                           const int32_t *kinds);
char *DropScalarFunction(const char *name);
int32_t TakeDroppedFunctions(int32_t owner, int32_t *ids, int32_t capacity);
int32_t StartQuery(int32_t owner, const char *query, const char *format,
                   const char *path);
int32_t NextCall(double *header);
int32_t CopyArguments(uint8_t *dest, double *layout);
void ReturnResult(const void *values, const int32_t *offsets,
                  const uint8_t *valid);
void FailCall(const char *message);
char *FinishQuery(void);
void FreeString(char *s);
