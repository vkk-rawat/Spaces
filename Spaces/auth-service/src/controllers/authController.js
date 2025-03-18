const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const router = express.Router();

// Mock user database
const users = [];

// Login endpoint
router.post('/login', async (req, res) => {
    const { email, password } = req.body;

    // Find the user
    const user = users.find(u => u.email === email);
    if (!user || !(await bcrypt.compare(password, user.password))) {
        return res.status(400).send('Invalid credentials');
    }

    // Generate a JWT token
    const token = jwt.sign({ email }, 'secret', { expiresIn: '1h' });

    // Return the token
    res.json({ token });
});

module.exports = router;