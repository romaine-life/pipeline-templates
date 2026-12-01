// The android suite's check (android-test-linux, or no test topic): the app's unit tests and
// lint, through Gradle, on the toolchain its release builds with.
import {gradle} from './toolchain.mjs';

await gradle(['test', 'lint']);
