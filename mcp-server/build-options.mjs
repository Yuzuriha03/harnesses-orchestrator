import path from 'node:path';

// Resolve explicit TypeScript paths without scanning restricted parent directories.
export const localTypescriptResolution = {
  plugins: [{
    name: 'local-typescript',
    setup(build) {
      build.onResolve({ filter: /\.ts$/ }, args => ({
        path: path.resolve(args.resolveDir, args.path),
      }));
    },
  }],
};
