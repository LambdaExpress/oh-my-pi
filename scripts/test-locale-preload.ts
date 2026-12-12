// Keep test output deterministic even when a suite releases its runtime locale pin.
Bun.env.LANG = Bun.env.OMP_TEST_LOCALE || "en_US.UTF-8";
delete Bun.env.LC_ALL;
delete Bun.env.LC_MESSAGES;
