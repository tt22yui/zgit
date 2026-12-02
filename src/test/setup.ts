/**
 * Vitest 全局 setup（仅 `// @vitest-environment jsdom` 的文件会用到 DOM）。
 *
 * 1. 注册 `@testing-library/jest-dom` 的断言（`toBeDisabled` / `toHaveTextContent` 等）；
 * 2. 每个用例后清理 React 树，避免上一个用例的 DOM 影响下一个（vitest 默认不开 globals，
 *    所以 RTL 的自动 cleanup 不会生效，这里手动注册）。
 */
import '@testing-library/jest-dom/vitest';

import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
});
