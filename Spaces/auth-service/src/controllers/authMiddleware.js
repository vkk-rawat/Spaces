const jwt = require('jsonwebtoken');

const authMiddleware = (req, res, next) => {
    const token = req.header('Authorization'); // Get the token from the header
    if (!token) return res.status(401).send('Access denied'); // No token provided

    try {
        const decoded = jwt.verify(token, 'secret'); // Verify the token
        req.user = decoded; // Attach the decoded user to the request object
        next(); // Proceed to the next middleware/route
    } catch (err) {
        res.status(400).send('Invalid token'); // Invalid token
    }
};

module.exports = authMiddleware;