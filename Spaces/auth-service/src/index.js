const express = require('express');
const authRouter = require('./controllers/authController');
const app = express();

// Middleware to parse JSON bodies
app.use(express.json());

// Use the auth router
app.use('/auth', authRouter);

// Start the server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Auth Service running on port ${PORT}`);
});