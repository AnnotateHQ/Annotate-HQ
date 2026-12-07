import { describe, it, expect } from 'vitest';
import { grantsManagement } from './roles';

describe('grantsManagement (when the server asks for the password)', () => {
  it('asks when someone is added as a manager or admin, not as an annotator', () => {
    expect(grantsManagement('manager')).toBe(true);
    expect(grantsManagement('admin')).toBe(true);
    expect(grantsManagement('annotator')).toBe(false);
  });

  it('asks for a promotion into management, not for a demotion', () => {
    expect(grantsManagement('manager', 'annotator')).toBe(true);
    expect(grantsManagement('admin', 'manager')).toBe(true);
    expect(grantsManagement('manager', 'admin')).toBe(false);
    expect(grantsManagement('annotator', 'manager')).toBe(false);
  });
});
