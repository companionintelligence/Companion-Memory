/**
 * `it` for a test that needs links, Unix permissions, or file names that are not text. Windows
 * offers an ordinary account none of these, so there the test is skipped. The API runs in a Linux
 * container, and CI runs all of these tests on Linux.
 */
export const itOnUnix = process.platform === 'win32' ? it.skip : it;
