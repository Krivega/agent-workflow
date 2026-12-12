// Reader Host joins all SDK Workers. Its callback can outlive the race with Worker.run().
export async function runBudgetHost(host, createFinalizer, observe, run) {
  let finalizer;
  try {
    finalizer = await createFinalizer();
  } catch (failure) {
    // Let the host release its already constructed Reader Workers and owner.
    return host.runUntil(async () => {
      throw failure;
    });
  }
  const failures = [];
  let callback;
  async function scenario() {
    await observe();
    if (!host.isClosing()) await run();
  }
  try {
    await host.runUntil(() => {
      callback = scenario();
      return callback;
    }, finalizer);
  } catch (failure) {
    failures.push(failure);
  }
  try {
    await callback;
  } catch (failure) {
    const reported = failures.some(
      (error) =>
        error === failure || (error instanceof AggregateError && error.errors.includes(failure)),
    );
    if (!reported) failures.push(failure);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'Budget host and callback failed', { cause: failures[0] });
}
