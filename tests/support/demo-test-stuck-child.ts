process.on('message', () => {});
process.on('disconnect', () => { setInterval(() => {}, 1000); });
process.send!({ type: 'ready' });
