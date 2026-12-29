/*
 * Minimal MIT-licensed bcryptprimitives.dll stand-in for Wine <= 8.13.
 * Rust 1.78+ binaries import ProcessPrng from bcryptprimitives.dll, which
 * older Wine versions lack. Forwards directly to advapi32!SystemFunction036.
 */
#include <windows.h>

BOOLEAN WINAPI SystemFunction036(PVOID buffer, ULONG length);

BOOL WINAPI ProcessPrng(PBYTE data, SIZE_T length)
{
    while (length > 0) {
        ULONG chunk = length > 0x10000000 ? 0x10000000 : (ULONG)length;
        if (!SystemFunction036(data, chunk)) {
            return FALSE;
        }
        data += chunk;
        length -= chunk;
    }
    return TRUE;
}
