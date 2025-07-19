import React from 'react'
import PropTypes from 'prop-types'
import { useNavigate } from 'react-router-dom'
import './cta.css'

const CTA = (props) => {
  const navigate = useNavigate()

  // Define informational cards about skills and experience
  const infoCards = [
    {
      title: "Strategic Leadership & Innovation",
      description: "Experienced in developing and implementing organizational strategies that drive innovation and operational excellence across complex systems.",
      action: "View Portfolio",
      link: "/portfolio"
    },
    {
      title: "Applied Artificial Intelligence",
      description: "Specialized in leveraging AI technologies to solve real-world problems in public administration and organizational management.",
      action: "See AI Projects",
      link: "/portfolio"
    },
    {
      title: "Data-Driven Decision Making",
      description: "Proven track record of using analytics and data science to inform strategic decisions and optimize organizational performance.",
      action: "Read About Methods",
      link: "/blog"
    },
    {
      title: "Project Portfolio Management",
      description: "Expert in managing complex project portfolios, resource allocation, and stakeholder coordination across multiple initiatives.",
      action: "Learn More",
      link: "/about"
    }
  ]

  const handleCardClick = (link) => {
    // Scroll to top of the page
    window.scrollTo({ top: 0, behavior: 'smooth' })
    // Navigate to the page
    navigate(link)
  }

  return (
    <div className="cta-steps-container">
      <div className="cta-steps-max-width">
        <div className="cta-steps-header">
          <h2 className="cta-steps-title">Core Competencies</h2>
          <p className="cta-steps-subtitle">Key areas of expertise and professional focus</p>
        </div>
        <div className="cta-cards-container">
          {infoCards.map((card, index) => (
            <div key={index} className={`cta-card cta-card-${index + 1}`}>
              <h3 className="cta-card-title">{card.title}</h3>
              <p className="cta-card-description">{card.description}</p>
              <button 
                className="cta-card-button" 
                onClick={() => handleCardClick(card.link)}
              >
                {card.action}
              </button>
              <span className="cta-card-number">{String(index + 1).padStart(2, '0')}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

CTA.defaultProps = {}
CTA.propTypes = {}

export default CTA
