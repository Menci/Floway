// @peculiar/x509 v3 delegates decorator metadata to tsyringe, which expects
// the Reflect metadata polyfill to be loaded before importing `@peculiar/x509`.
// Isolating the re-export keeps import ordering from moving the polyfill below.
import 'reflect-metadata';

export * from '@peculiar/x509';
