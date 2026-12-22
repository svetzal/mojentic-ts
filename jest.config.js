module.exports = {
  testEnvironment: 'node',
  setupFilesAfterEnv: ['<rootDir>/scripts/test-support/jest-setup.cjs'],
  roots: ['<rootDir>/src'],
  testMatch: ['**/*_spec.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/*_spec.ts',
    '!src/**/index.ts', // Exclude barrel exports from coverage
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html', 'json'],
  coverageThreshold: {
    global: {
      branches: 70,
      functions: 70,
      lines: 70,
      statements: 70
    }
  },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1'
  },
  verbose: true
};
